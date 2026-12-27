import { lstat, readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path';

/**
 * Whether a path a job's sandboxed commands may write reaches what no job may write: the runner's private files, the
 * nax home or the folders of other jobs. nax refuses to read a private path and to move it, but a command may
 * overwrite one in place where it is writable, and nax has no setting to deny that.
 */

/** As many links as one path may pass through before it cannot be judged. */
const MAX_LINK_HOPS = 40;

const expandHome = (entry: string): string =>
  entry === '~' ? homedir() : entry.startsWith('~/') ? join(homedir(), entry.slice(2)) : entry;

const realOrNull = (path: string): Promise<string | null> => realpath(path).catch(() => null);

const linkText = async (path: string): Promise<string | null> => {
  const stats = await lstat(path).catch(() => null);
  return stats?.isSymbolicLink() === true ? readlink(path) : null;
};

const segmentsOf = (path: string): string[] => path.split(sep).filter((part) => part !== '' && part !== '.');

/** Follows `segments` under `base`, through links that lead nowhere yet. null: too many links. */
async function walk(base: string, segments: readonly string[], hops: number): Promise<string | null> {
  const [segment, ...rest] = segments;
  if (segment === undefined) return base;
  if (segment === '..') return walk(dirname(base), rest, hops);
  const next = join(base, segment);
  const target = await linkText(next);
  if (target === null) return walk((await realOrNull(next)) ?? next, rest, hops);
  if (hops >= MAX_LINK_HOPS) return null;
  const root = isAbsolute(target) ? parse(target).root : '';
  return walk(root === '' ? base : root, [...segmentsOf(target.slice(root.length)), ...rest], hops + 1);
}

/** Where an absolute, normalized path leads: its real path, as far as it exists. */
async function placeOf(path: string): Promise<string | null> {
  const { root } = parse(path);
  return (await realOrNull(path)) ?? walk(root, segmentsOf(path.slice(root.length)), 0);
}

const within = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** What the jobs of a runner may not write. */
export interface WriteGuard {
  /** No entry may be one of these, lie in one or contain one. */
  readonly protectedPaths: readonly string[];
  /** Holds the clones and job folders of every job: an entry may reach it only inside the job's own clone. */
  readonly workspaceRoot: string;
}

/** The private paths, and the whole nax home: it holds the job profiles and what nax runs with. */
export const writeGuardOf = (
  config: { readonly workspaceRoot: string; readonly naxHome: string },
  privatePaths: readonly string[],
): WriteGuard => ({ protectedPaths: [...privatePaths, config.naxHome], workspaceRoot: config.workspaceRoot });

/**
 * nax resolves a relative entry against the folder a session runs in, which may be a worktree deeper in the clone, so
 * where one that leaves the repository ends up is not known here.
 */
function leavesByRelativePath(entry: string): boolean {
  if (isAbsolute(entry)) return false;
  const path = normalize(entry);
  return path === '..' || path.startsWith(`..${sep}`);
}

/** A relative entry for a folder of the repository, other than one under `.nax/`, which nax reads by name as an opt-in. */
function isFolderOfClone(entry: string): boolean {
  if (entry === '~' || entry.startsWith('~/') || isAbsolute(entry) || leavesByRelativePath(entry)) return false;
  const path = normalize(entry);
  return !path.startsWith(`.nax${sep}`) || path === `.nax${sep}`;
}

/**
 * The entries a job's profile holds: those that add to where its commands may write. A folder of the clone is writable
 * anyway, and naming it would have nax follow whatever is at that path when a command runs.
 */
export const writesBesideClone = (allowWrite: readonly string[]): string[] => allowWrite.filter((entry) => !isFolderOfClone(entry));

const overlaps = (a: string, b: string): boolean => within(a, b) || within(b, a);

const reachesOtherJobs = (entry: string, shared: readonly string[], clone: string): boolean =>
  !within(entry, clone) && shared.some((folder) => overlaps(entry, folder));

/** The workspace root, the job folders (which may be a link to another disk) and this job's clone. */
const workspaceFolders = (workspaceRoot: string, repoDir: string): string[] =>
  [workspaceRoot, join(workspaceRoot, '.jobs'), repoDir].map((path) => resolve(path));

/**
 * True when an entry of `allowWrite`, resolved as nax resolves it against the repository root, may not be written. An
 * entry counts both as written and where its links lead. A path that cannot be followed counts as not allowed.
 */
export async function writesGuardedPath(allowWrite: readonly string[], repoDir: string, guard: WriteGuard): Promise<boolean> {
  if (allowWrite.length === 0) return false;
  const entries = allowWrite.map(expandHome);
  if (entries.some(leavesByRelativePath)) return true;
  const written = entries.map((entry) => resolve(repoDir, entry));
  const [root, jobs, clone] = workspaceFolders(guard.workspaceRoot, repoDir) as [string, string, string];
  if (written.some((entry) => reachesOtherJobs(entry, [root, jobs], clone))) return true;
  const led = await Promise.all(written.map(placeOf));
  const guarded = await Promise.all(guard.protectedPaths.map((path) => placeOf(resolve(path))));
  const [realRoot, realJobs, realClone] = await Promise.all([root, jobs, clone].map(placeOf));
  if (!realRoot || !realJobs || !realClone) return true;
  return led.some((entry) => entry === null
    || reachesOtherJobs(entry, [realRoot, realJobs], realClone)
    || guarded.some((path) => path === null || overlaps(entry, path)));
}
