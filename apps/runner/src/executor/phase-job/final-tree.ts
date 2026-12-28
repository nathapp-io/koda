import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { inMirror, readMirror, type Mirror } from './phase-mirror';
import { PhaseStepError } from './phase-step-error';
import { chunks, listOrFail, rawDifferences } from './protected-content';

/** Path to the hash of its bytes on disk, as the untouched clone held them. */
export type RawHashes = Readonly<Record<string, string>>;

export type FinalTree = { ok: true; tree: string; kept: string[] } | { ok: false; newLinks: string[] };

const fields = (text: string): string[] => text.split('\0').filter((field) => field !== '');

export async function rawHash(repoDir: string, path: string): Promise<string> {
  const full = join(repoDir, path);
  const found = await lstat(full).catch(() => null);
  if (found === null) return 'absent';
  if (found.isSymbolicLink()) return `link:${await readlink(full)}`;
  if (!found.isFile()) return 'other';
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(full)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function gitlinks(mirror: Mirror, commit: string): Promise<string[]> {
  // `<mode> <type> <sha>\t<path>`
  const listed = fields(await mirror.git.ok(['ls-tree', '-r', '-z', '--full-tree', commit], inMirror(mirror)));
  return listed.filter((entry) => entry.startsWith('160000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

/** Puts the start commit's entry back for each path, or takes the path out when the start had none. */
async function keepStartEntries(mirror: Mirror, startSha: string, paths: readonly string[]): Promise<void> {
  for (const chunk of chunks(paths)) {
    const listed = fields(await mirror.git.ok(['ls-tree', '-z', '--full-tree', startSha, '--', ...chunk.map((path) => `:(literal)${path}`)], inMirror(mirror)));
    const entries = new Map(listed.map((entry) => {
      const [mode, , sha] = entry.slice(0, entry.indexOf('\t')).split(' ');
      return [entry.slice(entry.indexOf('\t') + 1), `${mode},${sha}`] as const;
    }));
    const kept = chunk.flatMap((path) => (entries.has(path) ? ['--cacheinfo', `${entries.get(path)},${path}`] : []));
    const gone = chunk.filter((path) => !entries.has(path));
    if (kept.length > 0) await readMirror(mirror, ['update-index', '--add', ...kept]);
    if (gone.length > 0) await readMirror(mirror, ['update-index', '--force-remove', '--', ...gone]);
  }
}

/**
 * The tree of what the clone's work tree holds, staged in the mirror's index on top of `base`. git never enters a
 * nested repository, whose own settings could name a command: one that is new since `startSha` is refused before any
 * `add`, and one the start already had stays as `base` records it. A path of `unchanged` whose bytes are still those
 * keeps the start commit's entry, so that files the repository never normalized are not rewritten.
 */
export async function workTreeTree(mirror: Mirror, base: string, startSha: string, unchanged: RawHashes = {}): Promise<FinalTree> {
  const atBase = await gitlinks(mirror, base);
  const atStart = new Set(await gitlinks(mirror, startSha));
  await rm(join(mirror.dir, 'index'), { force: true });
  await readMirror(mirror, ['read-tree', base]);
  // A nested repository nothing tracks is listed as its folder, with a slash.
  const untracked = await listOrFail(mirror, ['ls-files', '--others', '--exclude-standard', '-z']);
  const nested = untracked.filter((path) => path.endsWith('/')).map((path) => path.slice(0, -1));
  const newLinks = [...new Set([...atBase, ...nested].filter((path) => !atStart.has(path)))].sort();
  if (newLinks.length > 0) return { ok: false, newLinks };
  const excluded = [...new Set([...atBase, ...nested])].map((path) => `:(exclude,literal)${path}`);
  await readMirror(mirror, ['add', '-A', '--', '.', ...excluded]);
  const same = await Promise.all(Object.entries(unchanged).map(async ([path, hash]) => (await rawHash(mirror.repoDir, path) === hash ? path : null)));
  const kept = same.filter((path) => path !== null);
  await keepStartEntries(mirror, startSha, kept);
  return { ok: true, tree: await readMirror(mirror, ['write-tree']), kept };
}

/**
 * Before the agent, on the untouched clone: the paths an `add` would change although nothing was done, and the
 * protected files that the checkout itself wrote differently from their blob.
 */
export async function recordUnchanged(mirror: Mirror, startSha: string, patterns: readonly string[]): Promise<RawHashes> {
  const built = await workTreeTree(mirror, startSha, startSha);
  if (!built.ok) throw new PhaseStepError('checkout: untracked repository in a new clone');
  const differs = fields(await mirror.git.ok(['diff-tree', '-r', '--no-renames', '--name-only', '-z', `${startSha}^{tree}`, built.tree], inMirror(mirror)));
  await readMirror(mirror, ['read-tree', startSha]);
  const paths = [...new Set([...differs, ...await rawDifferences(mirror, patterns)])];
  return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await rawHash(mirror.repoDir, path)] as const)));
}
