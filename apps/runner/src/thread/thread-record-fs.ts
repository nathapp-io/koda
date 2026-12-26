import { cp, lstat, open, readFile, readdir, readlink, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { movedName } from './thread-paths';

/** What a move does to the disk; a spec replaces it to stand in for another volume or a crash. */
export interface RecordFs {
  readonly rename: typeof rename;
  readonly cp: typeof cp;
  readonly rm: typeof rm;
  /** Puts one file, or one folder's entries, on disk. */
  readonly sync: (path: string) => Promise<void>;
}

export const NODE_FS: RecordFs = {
  rename,
  cp,
  rm,
  async sync(path) {
    const handle = await open(path, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};

export const statOrNull = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

/** `path`, or `path.old`, `path.old-1` and so on. */
const nameAt = (path: string, aside: number): string => (aside === 0 ? path : `${path}.old${aside === 1 ? '' : `-${aside - 1}`}`);

/** The first of those that is free, from `from` on. */
async function freeName(path: string, from = 0): Promise<string> {
  let aside = from;
  while ((await statOrNull(nameAt(path, aside))) !== null) aside += 1;
  return nameAt(path, aside);
}

/** True when both exist and hold the same files with the same bytes. */
export async function sameContent(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([statOrNull(left), statOrNull(right)]);
  if (a === null || b === null) return false;
  if (a.isSymbolicLink() || b.isSymbolicLink()) {
    return a.isSymbolicLink() && b.isSymbolicLink() && (await readlink(left)) === (await readlink(right));
  }
  if (a.isFile() && b.isFile()) return a.size === b.size && (await readFile(left)).equals(await readFile(right));
  if (!a.isDirectory() || !b.isDirectory()) return false;
  const [names, others] = await Promise.all([left, right].map(async (dir) => (await readdir(dir)).sort()));
  if (names === undefined || others === undefined || names.join('\0') !== others.join('\0')) return false;
  for (const name of names) if (!(await sameContent(join(left, name), join(right, name)))) return false;
  return true;
}

async function syncTree(fs: RecordFs, path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) for (const name of await readdir(path)) await syncTree(fs, join(path, name));
  await fs.sync(path);
}

/** Whole and on disk, or not there: copied under a temporary name, then renamed. */
async function copyInto(fs: RecordFs, source: string, destination: string): Promise<void> {
  const staging = join(dirname(destination), `.${basename(destination)}.moving`);
  await fs.rm(staging, { recursive: true, force: true });
  try {
    await fs.cp(source, staging, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    await syncTree(fs, staging);
    await fs.rename(staging, destination);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** True when `target`, or with `aside` one of its set-aside names, already holds what `source` holds. */
async function heldAlready(source: string, target: string, aside: boolean): Promise<boolean> {
  if (!aside) return sameContent(source, target);
  for (let at = 1; (await statOrNull(nameAt(target, at))) !== null; at += 1) {
    if (await sameContent(source, nameAt(target, at))) return true;
  }
  return false;
}

/**
 * One name of a record into place, or with `aside` beside what holds that name, whole at every step. From another
 * volume it is copied, and the record folder is on disk before the source stops being a record: it is renamed first,
 * so a source that cannot be removed is not copied again.
 */
export async function moveName(fs: RecordFs, source: string, target: string, aside = false): Promise<void> {
  const destination = await freeName(target, aside ? 1 : 0);
  try {
    await fs.rename(source, destination);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  if (!(await heldAlready(source, target, aside))) await copyInto(fs, source, destination);
  await fs.sync(dirname(destination));
  await fs.sync(dirname(dirname(destination)));
  const leftover = await freeName(join(dirname(source), movedName(basename(source))));
  await fs.rename(source, leftover);
  await fs.rm(leftover, { recursive: true, force: true }).catch(() => undefined);   // it is private while it stays
}
