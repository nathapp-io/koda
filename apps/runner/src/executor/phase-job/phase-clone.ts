import { chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { GitIdentity } from '@nathapp/fleet-protocol';
import { errorMessage } from '../../errors';
import { assertSegment } from '../../paths/safe-segment';
import type { Git } from '../git';
import { configureRepoHelper } from '../workspace';
import { endLeftovers } from './leftover-processes';
import { runMirror, type Mirror } from './phase-mirror';

/** Under the workspace root, so that nax's trust entry covers it; no owner starts with a dot, so no shared clone is here. */
export const PHASE_CLONES_DIR = '.phase';

type Warn = (message: string) => void;

/** From the job id alone, so that a restarted daemon finds it. */
export function phaseCloneDir(workspaceRoot: string, jobId: string): string {
  return join(resolve(workspaceRoot), PHASE_CLONES_DIR, assertSegment('jobId', jobId));
}

const isRealFolder = (path: string): Promise<boolean> => lstat(path).then((found) => found.isDirectory(), () => false);

/** A tree may hold read-only folders (a Go module cache), which nothing can be removed from. Links are not followed. */
async function makeRemovable(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) if (entry.isDirectory()) await makeRemovable(join(dir, entry.name));
}

/**
 * Ends what still works in the clone, then removes it. Only a real folder in a real parent is removed. A failure is a
 * warning: the next start or phase tries again.
 */
export async function removePhaseClone(workspaceRoot: string, jobId: string, warn: Warn): Promise<void> {
  const dir = phaseCloneDir(workspaceRoot, jobId);
  if (!await isRealFolder(join(resolve(workspaceRoot), PHASE_CLONES_DIR)) || !await isRealFolder(dir)) return;
  try {
    const ended = await endLeftovers({ repoDir: dir, pgid: null, selfPid: process.pid });
    if (!ended.ok) warn(`phase clone of job ${jobId}: ${ended.reason}`);
    await makeRemovable(dir);
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    warn(`phase clone of job ${jobId} could not be removed: ${errorMessage(error)}`);
  }
}

/** Removes the clones a killed daemon left: every one whose job is not live in the journal. */
export async function sweepPhaseClones(workspaceRoot: string, live: ReadonlySet<string>, warn: Warn): Promise<void> {
  const parent = join(resolve(workspaceRoot), PHASE_CLONES_DIR);
  if (!await isRealFolder(parent)) return;
  const entries = await readdir(parent, { withFileTypes: true });
  for (const entry of entries) {
    // A name that is no job id was not made here.
    if (entry.isDirectory() && /^[A-Za-z0-9._-]+$/.test(entry.name) && !live.has(entry.name)) await removePhaseClone(workspaceRoot, entry.name, warn);
  }
}

/** The empty folder of a new attempt. */
export async function makeCloneFolder(workspaceRoot: string, jobId: string, warn: Warn): Promise<string> {
  const parent = join(resolve(workspaceRoot), PHASE_CLONES_DIR);
  await mkdir(parent, { recursive: true });
  if (!await isRealFolder(parent)) throw new Error('phase clone folder is not a folder');
  await removePhaseClone(workspaceRoot, jobId, warn);
  const dir = phaseCloneDir(workspaceRoot, jobId);
  await mkdir(dir);
  return dir;
}

export interface FillCloneInput {
  readonly git: Git;
  readonly mirror: Mirror;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly branch: string;
  readonly identity: GitIdentity;
  readonly credentialHelper: string | null;
}

/**
 * A repository of its own, filled from the mirror by a real transfer: no alternates and no hard links, and `origin`
 * is the assigned URL, as in a clone of it.
 */
export async function fillClone(input: FillCloneInput): Promise<void> {
  const { git, mirror, cloneUrl, defaultBranch, branch, identity, credentialHelper } = input;
  const options = { cwd: mirror.repoDir };
  await git.ok(['init', '-q'], options);
  await git.ok(['remote', 'add', 'origin', cloneUrl], options);
  const pushed = (await runMirror(mirror, ['rev-parse', '-q', '--verify', 'refs/remote/mission'])).code === 0;
  const refs = [`+refs/remote/default:refs/remotes/origin/${defaultBranch}`, ...(pushed ? [`+refs/remote/mission:refs/remotes/origin/${branch}`] : [])];
  await git.ok(['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--', mirror.dir, ...refs],
    { ...options, fileProtocol: 'always', env: { GIT_ALLOW_PROTOCOL: 'file' } });
  await git.ok(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`], options);
  await git.ok(['update-ref', `refs/heads/${defaultBranch}`, `refs/remotes/origin/${defaultBranch}`], options);
  await git.ok(['config', 'user.name', identity.name], options);
  await git.ok(['config', 'user.email', identity.email], options);
  if (credentialHelper !== null) await configureRepoHelper(git, mirror.repoDir, credentialHelper);
}
