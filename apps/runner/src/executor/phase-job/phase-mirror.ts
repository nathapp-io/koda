import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import type { Git, GitOptions, GitResult } from '../git';
import { transportEnv } from '../workspace';
import { textOf } from './git-settings';
import { NO_REPLACE } from './protected-paths';

/** In the runner's home; no owner starts with a dot, so no clone can be here. */
export const PHASE_MIRRORS_DIR = '.phase-mirrors';

/** One per koda repository. */
export function phaseMirrorDir(root: string, repo: AssignPayload['repo']): string {
  return join(root, createHash('sha256').update(`${repo.provider}\n${repo.owner}\n${repo.name}`).digest('hex'));
}

/**
 * The runner's own repository of a koda repository. The agent cannot reach it, so what it holds is what git hashed on
 * the way in. Its work tree, when a command needs one, is the clone's: read, never its `.git`.
 */
export interface Mirror {
  readonly git: Git;
  readonly dir: string;
  readonly repoDir: string;
}

export const mirrorEnv = ({ dir, repoDir }: Mirror): Readonly<Record<string, string>> => ({ ...NO_REPLACE, GIT_DIR: dir, GIT_WORK_TREE: repoDir });

export const inMirror = (mirror: Mirror, extra: Partial<GitOptions> = {}): GitOptions =>
  ({ ...extra, cwd: mirror.repoDir, env: { ...mirrorEnv(mirror), ...extra.env } });

export const runMirror = (mirror: Mirror, args: readonly string[], extra?: Partial<GitOptions>): Promise<GitResult> =>
  mirror.git.run(args, inMirror(mirror, extra));

export const readMirror = async (mirror: Mirror, args: readonly string[], extra?: Partial<GitOptions>): Promise<string> =>
  (await mirror.git.ok(args, inMirror(mirror, extra))).trim();

/** What decides what git runs and where it reads or sends. */
const SETTINGS = [
  'config', 'config.worktree', 'commondir', 'hooks', 'info', 'objects/info/alternates', 'objects/info/http-alternates',
  // A killed daemon's lock would fail every later phase.
  'config.lock',
];
/** What else a new phase starts without. The objects and remote refs stay. */
const LEFT_BY_A_PHASE = [
  'HEAD', 'index', 'shallow', 'worktrees', 'refs/koda',
  'HEAD.lock', 'index.lock', 'packed-refs.lock', 'refs/remote/default.lock', 'refs/remote/mission.lock',
];
const CONFIG: readonly (readonly [string, string])[] = [
  ['gc.autoDetach', 'false'], ['maintenance.autoDetach', 'false'], ['protocol.version', '2'],
];

const remove = (dir: string, names: readonly string[]) => Promise.all(names.map((name) => rm(join(dir, name), { recursive: true, force: true })));

/** Writes the mirror's settings anew: the gates are host code, and may have written into it. Needs no work tree. */
export async function resetMirrorSettings(git: Git, dir: string): Promise<void> {
  await remove(dir, SETTINGS);
  await git.ok(['init', '-q', '--bare', '--template=', dir], { cwd: dir });
  for (const [key, value] of CONFIG) await git.ok(['config', key, value], { cwd: dir, env: { GIT_DIR: dir } });
}

export async function openMirror(mirror: Mirror): Promise<void> {
  await mkdir(mirror.dir, { recursive: true, mode: 0o700 });
  await remove(mirror.dir, LEFT_BY_A_PHASE);
  await resetMirrorSettings(mirror.git, mirror.dir);
}

/**
 * What nax keeps out of commits is listed in the clone's own exclude file. It can hide a file from the commit only:
 * the protected paths are listed without it.
 */
export async function copyExcludes(mirror: Mirror): Promise<void> {
  const text = await textOf(join(mirror.repoDir, '.git', 'info', 'exclude'));
  await mkdir(join(mirror.dir, 'info'), { recursive: true });
  await writeFile(join(mirror.dir, 'info', 'exclude'), text ?? '');
}

const FETCH = ['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head'] as const;

export interface RemoteInput {
  readonly mirror: Mirror;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly branch: string;
  readonly credentialHelper: string | null;
  readonly allowLocalCloneUrls: boolean;
}

/**
 * `refs/remote/default`, and `refs/remote/mission` when the mission branch has been pushed, from the assigned URL.
 * False when the remote has no default branch of that name.
 */
export async function fetchRemote(input: RemoteInput): Promise<boolean> {
  const { mirror, cloneUrl, defaultBranch, branch, credentialHelper, allowLocalCloneUrls } = input;
  const options = { credentialHelper, processGroup: true, fileProtocol: allowLocalCloneUrls ? 'always' : 'never', env: transportEnv(allowLocalCloneUrls) } as const;
  const mission = `refs/heads/${branch}`;
  const base = `refs/heads/${defaultBranch}`;
  const listed = (await readMirror(mirror, ['ls-remote', '--', cloneUrl, base, mission], options)).split('\n').map((line) => line.split('\t')[1]);
  if (!listed.includes(base)) return false;
  const pushed = listed.includes(mission);
  await readMirror(mirror, ['update-ref', '-d', 'refs/remote/mission']);
  const refs = [`+refs/heads/${defaultBranch}:refs/remote/default`, ...(pushed ? [`+${mission}:refs/remote/mission`] : [])];
  await readMirror(mirror, [...FETCH, '--', cloneUrl, ...refs], options);
  return true;
}

const LOCAL = { fileProtocol: 'always', env: { GIT_ALLOW_PROTOCOL: 'file' } } as const;

/**
 * A commit of the clone, by a real transfer: every object is hashed again on arrival, so one whose content is not what
 * its name says is missing here and the fetch fails.
 */
export async function takeFromClone(mirror: Mirror, sha: string, name: string): Promise<void> {
  await readMirror(mirror, [...FETCH, '--', mirror.repoDir, `+${sha}:refs/koda/${name}`], LOCAL);
}

/** `--no-recurse-submodules` and no automatic upkeep: nothing but the clone's own unchanged settings is read. */
const INTO_CLONE = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'fetch.unpackLimit=1'] as const;
/** What an unfinished merge, pick or rebase leaves in `.git`. */
const UNFINISHED = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'SQUASH_MSG', 'rebase-merge', 'rebase-apply'];

/**
 * Points the clone's mission branch and index at `sha`, whose tree the mirror's index holds. The index is copied, so
 * no git command reads the work tree or enters a nested repository.
 */
export async function giveToClone(mirror: Mirror, sha: string, branch: string): Promise<void> {
  const { git, repoDir, dir } = mirror;
  const options = { cwd: repoDir, env: { ...NO_REPLACE, ...LOCAL.env }, fileProtocol: LOCAL.fileProtocol };
  await readMirror(mirror, ['update-ref', 'refs/koda/give', sha]);
  await git.ok([...INTO_CLONE, ...FETCH, '--', dir, 'refs/koda/give'], options);
  await git.ok(['update-ref', '--no-deref', `refs/heads/${branch}`, sha], options);
  await git.ok(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], options);
  const gitDir = join(repoDir, '.git');
  await Promise.all(['index', 'index.lock', ...UNFINISHED].map((name) => rm(join(gitDir, name), { recursive: true, force: true })));
  await copyFile(join(dir, 'index'), join(gitDir, 'index'), constants.COPYFILE_EXCL);
}
