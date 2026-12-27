import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { RunnerFolders } from '../config/runner-config';
import { neighbourPaths } from './neighbour-config';
import { PHASE_MIRRORS_DIR } from './phase-job/phase-mirror';
import { THREADS_DIR, THREAD_RECORDS_DIR, isMovedRecordName, isThreadRecordName, threadRecordsRoot } from '../thread/thread-paths';

/**
 * The files and folders no sandboxed command may read: everything in this runner's home except the folders clones and
 * worktrees live in, every runner home beside it, and the folder of the credential sockets. The list does not grow
 * with the number of threads: their records are one folder of the home, and only a record not yet moved there is
 * listed by itself.
 */

/** Folders of a runner home that commands read from: clones, mirrors, skills and the threads' checkouts. */
const OPEN_FOLDERS = ['workspace', 'project-code', 'skills', THREADS_DIR];
/** The sandbox takes literal paths only: a profile naming one of these is refused by nax. */
const PATTERN_CHARS = /[*?[\]{}]/;

const within = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const realOrNull = (path: string): Promise<string | null> => realpath(path).catch(() => null);
const namesIn = (dir: string): Promise<string[]> => readdir(dir).catch(() => []);
const unnameable = (reason: string): Error => new Error(`sandbox rules not readable: ${reason} has one of * ? [ ] { }`);

interface HomeRules {
  readonly home: string;
  /** Folders under the home that stay readable, and so does every folder that holds one. */
  readonly kept: readonly string[];
  /** The workspace root is the home itself: its folders are clones, so only files are private. */
  readonly homeIsWorkspace: boolean;
  readonly socketDir: string;
}

async function privateEntry(path: string, rules: HomeRules): Promise<string[]> {
  if (rules.kept.some((folder) => within(path, folder))) return [];
  const holdsKept = rules.kept.some((folder) => within(folder, path));
  if (!within(path, rules.home)) {
    // A link that leads out of the home: never a path that holds a worktree or the socket folder among other things.
    return holdsKept || (path !== rules.socketDir && within(rules.socketDir, path)) ? [] : [path];
  }
  if (!holdsKept) return [path];
  const children = await Promise.all((await namesIn(path)).map(async (name) => {
    const child = await realOrNull(join(path, name));
    return child === null || within(path, child) ? [] : privateEntry(child, rules);
  }));
  return children.flat();
}

const openFolders = (home: string): Promise<string[]> =>
  Promise.all(OPEN_FOLDERS.map(async (name) => (await realOrNull(join(home, name))) ?? join(home, name)));

/** Folders of a home that are private even where its folders are otherwise clones. */
const PRIVATE_FOLDERS: readonly string[] = ['private', THREAD_RECORDS_DIR, PHASE_MIRRORS_DIR];

/** Records still inside a thread folder, where an older layout kept them: the folder itself stays readable. */
async function unmovedRecords(home: string, kept: readonly string[]): Promise<string[]> {
  const threads = join(home, THREADS_DIR);
  const found = await Promise.all((await namesIn(threads)).map(async (thread) => {
    const names = (await namesIn(join(threads, thread))).filter((name) => isThreadRecordName(name) || isMovedRecordName(name));
    return Promise.all(names.map((name) => realOrNull(join(threads, thread, name))));
  }));
  // A link there may lead anywhere: never to the home, or to a path that holds folders commands work in.
  return found.flat().filter((path): path is string =>
    path !== null && !within(home, path) && !kept.some((folder) => within(folder, path)));
}

async function homePrivatePaths(home: string, names: readonly string[], workspaceRoot: string, socketDir: string): Promise<string[]> {
  const rules: HomeRules = {
    home,
    kept: [...(await openFolders(home)), workspaceRoot].filter((folder) => !within(home, folder)),
    homeIsWorkspace: workspaceRoot === home,
    socketDir,
  };
  const listed = await Promise.all(names.map(async (name) => {
    const path = await realOrNull(join(home, name));
    if (path === null || within(home, path)) return [];
    if (rules.homeIsWorkspace && !PRIVATE_FOLDERS.includes(name) && (await stat(path)).isDirectory()) return [];
    return privateEntry(path, rules);
  }));
  return [...listed.flat(), ...(await unmovedRecords(home, rules.kept))];
}

/** The other runner homes beside this one: a folder with an `identity.json`. One this user cannot read is left out. */
async function siblingHomes(parents: readonly string[], home: string): Promise<string[]> {
  const candidates = (await Promise.all(parents.map(async (parent) => (await namesIn(parent)).map((name) => join(parent, name))))).flat();
  const homes = await Promise.all(candidates.map(async (candidate) => {
    const identity = await stat(join(candidate, 'identity.json')).catch(() => null);
    return identity?.isFile() === true ? realOrNull(candidate) : null;
  }));
  return [...new Set(homes.filter((path): path is string => path !== null && path !== home))];
}

/**
 * A home beside this one is private as a whole, whatever layout it has. One that holds what this runner works with is
 * listed by the rules of this runner's own home.
 */
async function siblingPrivatePaths(sibling: string, own: { home: string; workspaceRoot: string; socketDir: string }): Promise<string[]> {
  if (![own.home, own.workspaceRoot, own.socketDir].some((path) => within(path, sibling))) return [sibling];
  return homePrivatePaths(sibling, await namesIn(sibling), own.workspaceRoot, own.socketDir);
}

/** A folder or file outside a home, or nothing when there is none or listing it would close a folder commands read from. */
async function outsidePath(path: string, what: string, folders: readonly string[], warn: (message: string) => void): Promise<string[]> {
  const real = await realOrNull(path);
  if (real === null) return [];
  if (!folders.some((folder) => within(folder, real))) return [real];
  warn(`${what} stays readable to sandboxed commands, it holds folders they work in: ${real}`);
  return [];
}

/**
 * The job profiles hold the approval relay's address and secret, and a profile's `.env` may hold values. nax closes
 * the credential files of its own home itself.
 */
async function ownProfiles(naxHome: string, folders: readonly string[], warn: (message: string) => void): Promise<string[]> {
  const profiles = join(naxHome, 'profiles');
  // A list holds only what exists, and the first profile may be written after this one is made.
  await mkdir(profiles, { recursive: true, mode: 0o700 });
  return outsidePath(profiles, 'the nax profiles folder', folders, warn);
}

export interface PrivatePathsInput {
  readonly homeDir: string;
  readonly socketDir: string;
  readonly naxHome: string;
  readonly workspaceRoot: string;
  /** Where a runner beside this one keeps its sockets and nax home when its `runner.json` names neither. */
  readonly neighbourDefaults: RunnerFolders;
  /** Told, at most once each, about what stays readable although it is private. */
  readonly warn: (message: string) => void;
}

/** Read at every start of a job or session: files may have been added since. */
export async function runnerPrivatePaths(input: PrivatePathsInput): Promise<readonly string[]> {
  const home = await realpath(input.homeDir);
  const socketDir = (await realOrNull(input.socketDir)) ?? resolve(input.socketDir);
  const workspaceRoot = (await realOrNull(input.workspaceRoot)) ?? resolve(input.workspaceRoot);
  if (PATTERN_CHARS.test(home) || PATTERN_CHARS.test(socketDir)) throw unnameable('the runner home or socket folder path');
  // A list holds only what exists: the record folder is there before the first record, so later ones are covered.
  await mkdir(threadRecordsRoot(home), { recursive: true, mode: 0o700 });
  // Likewise the mirrors: a job that started before the first phase of this home has them closed to it too.
  await mkdir(join(home, PHASE_MIRRORS_DIR), { recursive: true, mode: 0o700 });
  const own = await homePrivatePaths(home, await readdir(home), workspaceRoot, socketDir);
  const parents = [...new Set([dirname(home), dirname(resolve(input.homeDir))])];
  const siblings = await siblingHomes(parents, home);
  const refused = siblings.find((sibling) => PATTERN_CHARS.test(sibling));
  if (refused !== undefined) throw unnameable(`the runner home ${refused}`);
  const beside = await Promise.all(siblings.map((sibling) => siblingPrivatePaths(sibling, { home, workspaceRoot, socketDir })));
  const homes = [...own, ...beside.flat()];
  const folders = [...(await openFolders(home)), workspaceRoot];
  const named = (await Promise.all(siblings.map((sibling) => neighbourPaths(sibling, input.neighbourDefaults, input.warn)))).flat();
  const elsewhere = await Promise.all([
    outsidePath(input.socketDir, 'the socket folder', folders, input.warn),
    ownProfiles(input.naxHome, folders, input.warn),
    ...named.map((path) => outsidePath(path, 'a folder of a runner beside this one', folders, input.warn)),
  ]);
  // What a listed folder already holds is not listed again.
  const added = elsewhere.flat().filter((path) => !homes.some((folder) => within(path, folder)));
  const listed = [...new Set([...homes, ...added])].sort();
  const unnamed = listed.filter((path) => PATTERN_CHARS.test(path));
  if (unnamed.length > 0) input.warn(`stays readable to sandboxed commands, the sandbox cannot name it: ${unnamed.join(', ')}`);
  return listed.filter((path) => !PATTERN_CHARS.test(path));
}
