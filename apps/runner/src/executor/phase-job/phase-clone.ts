import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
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
const isGone = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** What moves and opens a tree before it is removed; a spec watches the order. */
export interface RemovalFs {
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly chmod: (path: string, mode: number) => Promise<void>;
}
const REMOVAL_FS: RemovalFs = { rename, chmod };

/** Where clones are removed: among the mirrors, which no sandboxed command reads or writes, and no mirror has this name. */
export const phaseTrashDir = (mirrorRoot: string): string => join(mirrorRoot, '.trash');

/** A tree may hold read-only folders (a Go module cache), which nothing can be removed from. Links are not followed. */
async function makeRemovable(dir: string, fs: RemovalFs): Promise<void> {
  await fs.chmod(dir, 0o700);
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) if (entry.isDirectory()) await makeRemovable(join(dir, entry.name), fs);
}

/** macOS moves a folder to another parent only when it is writable. Opened without following, so a link is refused. */
async function openUp(dir: string): Promise<void> {
  const folder = await open(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await folder.chmod(0o700);
  } finally {
    await folder.close();
  }
}

/** Renames the clone into a new folder of `trashDir`; null when it cannot be moved there. */
async function moveAway(dir: string, trashDir: string, fs: RemovalFs): Promise<string | null> {
  let held: string | null = null;
  try {
    await mkdir(trashDir, { recursive: true, mode: 0o700 });
    held = await mkdtemp(join(trashDir, 'clone-'));
    const to = join(held, 'tree');
    await fs.rename(dir, to).catch(async (error: unknown) => {
      if (!['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await openUp(dir);
      await fs.rename(dir, to);
    });
    return held;
  } catch {
    if (held !== null) await rmdir(held).catch(() => undefined);
    return null;
  }
}

/** A tree nothing but this runner can reach: opened up, then removed. A link put in its place is only unlinked. */
async function removeHeld(path: string, fs: RemovalFs): Promise<void> {
  if (await isRealFolder(path)) {
    await makeRemovable(path, fs);
    for (const name of await readdir(path)) await rm(join(path, name), { recursive: true, force: true });
  }
  await rm(path, { recursive: true, force: true });
}

/**
 * Ends what still works in the clone, then removes it. Only a real folder in a real parent is removed. The clone is
 * first moved out of reach, so that no folder of it can be swapped for a link while its modes change; when it cannot
 * be moved, no mode is changed. A failure is a warning: the next start or phase tries again.
 */
export async function removePhaseClone(workspaceRoot: string, jobId: string, trashDir: string | null, warn: Warn, fs: RemovalFs = REMOVAL_FS): Promise<void> {
  const dir = phaseCloneDir(workspaceRoot, jobId);
  if (!await isRealFolder(join(resolve(workspaceRoot), PHASE_CLONES_DIR)) || !await isRealFolder(dir)) return;
  try {
    const ended = await endLeftovers({ repoDir: dir, pgid: null, selfPid: process.pid });
    if (!ended.ok) warn(`phase clone of job ${jobId}: ${ended.reason}`);
    const held = trashDir === null ? null : await moveAway(dir, trashDir, fs);
    if (held === null) await rm(dir, { recursive: true, force: true });
    else await removeHeld(held, fs);
  } catch (error) {
    warn(`phase clone of job ${jobId} could not be removed: ${errorMessage(error)}`);
  }
}

/** What an earlier removal moved and did not finish. */
async function emptyTrash(trashDir: string, warn: Warn): Promise<void> {
  if (!await isRealFolder(trashDir)) return;
  for (const name of await readdir(trashDir)) {
    try {
      await removeHeld(join(trashDir, name), REMOVAL_FS);
    } catch (error) {
      // Another job's removal may be at work on it.
      if (!isGone(error)) warn(`a removed phase clone could not be deleted: ${errorMessage(error)}`);
    }
  }
}

/** Removes the clones a killed daemon left: every one whose job is not live in the journal. */
export async function sweepPhaseClones(workspaceRoot: string, live: ReadonlySet<string>, trashDir: string, warn: Warn): Promise<void> {
  await emptyTrash(trashDir, warn);
  const parent = join(resolve(workspaceRoot), PHASE_CLONES_DIR);
  if (!await isRealFolder(parent)) return;
  const entries = await readdir(parent, { withFileTypes: true });
  for (const entry of entries) {
    // A name that is no job id was not made here.
    if (entry.isDirectory() && /^[A-Za-z0-9._-]+$/.test(entry.name) && !live.has(entry.name)) await removePhaseClone(workspaceRoot, entry.name, trashDir, warn);
  }
}

/** The empty folder of a new attempt. */
export async function makeCloneFolder(workspaceRoot: string, jobId: string, trashDir: string, warn: Warn): Promise<string> {
  const parent = join(resolve(workspaceRoot), PHASE_CLONES_DIR);
  await mkdir(parent, { recursive: true });
  if (!await isRealFolder(parent)) throw new Error('phase clone folder is not a folder');
  await removePhaseClone(workspaceRoot, jobId, trashDir, warn);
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
    { ...options, processGroup: true, fileProtocol: 'always', env: { GIT_ALLOW_PROTOCOL: 'file' } });
  await git.ok(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`], options);
  await git.ok(['update-ref', `refs/heads/${defaultBranch}`, `refs/remotes/origin/${defaultBranch}`], options);
  await git.ok(['config', 'user.name', identity.name], options);
  await git.ok(['config', 'user.email', identity.email], options);
  if (credentialHelper !== null) await configureRepoHelper(git, mirror.repoDir, credentialHelper);
}
