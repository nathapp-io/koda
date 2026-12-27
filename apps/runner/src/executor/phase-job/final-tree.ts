import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { inMirror, readMirror, type Mirror } from './phase-mirror';

export type FinalTree = { ok: true; tree: string } | { ok: false; newLinks: string[] };

const fields = (text: string): string[] => text.split('\0').filter((field) => field !== '');

async function gitlinks(mirror: Mirror, commit: string): Promise<string[]> {
  // `<mode> <type> <sha>\t<path>`
  const listed = fields(await mirror.git.ok(['ls-tree', '-r', '-z', '--full-tree', commit], inMirror(mirror)));
  return listed.filter((entry) => entry.startsWith('160000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

/**
 * The tree of what the clone's work tree holds, staged in the mirror's index on top of `base`. git never enters a
 * nested repository, whose own settings could name a command: one that is new since `startSha` is refused before any
 * `add`, and one the start already had stays as `base` records it.
 */
export async function workTreeTree(mirror: Mirror, base: string, startSha: string): Promise<FinalTree> {
  const atBase = await gitlinks(mirror, base);
  const atStart = new Set(await gitlinks(mirror, startSha));
  await rm(join(mirror.dir, 'index'), { force: true });
  await readMirror(mirror, ['read-tree', base]);
  // A nested repository nothing tracks is listed as its folder, with a slash.
  const untracked = fields(await mirror.git.ok(['ls-files', '--others', '--exclude-standard', '-z'], inMirror(mirror)));
  const nested = untracked.filter((path) => path.endsWith('/')).map((path) => path.slice(0, -1));
  const newLinks = [...new Set([...atBase, ...nested].filter((path) => !atStart.has(path)))].sort();
  if (newLinks.length > 0) return { ok: false, newLinks };
  const excluded = [...new Set([...atBase, ...nested])].map((path) => `:(exclude,literal)${path}`);
  await readMirror(mirror, ['add', '-A', '--', '.', ...excluded]);
  return { ok: true, tree: await readMirror(mirror, ['write-tree']) };
}
