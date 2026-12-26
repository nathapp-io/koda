import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { GitIdentity } from '@nathapp/fleet-protocol';
import { GitError, reasonFromError, type Git } from '../executor/git';
import { GIT_REF_RE } from '../executor/refs';
import { ensureClone } from '../executor/workspace';
import type { Logger } from '../logger';
import { assertFeature, assertSegment } from '../paths/safe-segment';
import { RepoMutex } from '../supervisor/repo-mutex';
import { moveThreadRecord, recordsFailure, ThreadRecordsError } from './thread-records';
import { threadDirFor, threadMetaPath, threadRecordDir, threadProjectWorktreesDir, threadWorktreeDir } from './thread-paths';

/**
 * `stale` is true when the existing worktree could not move to the branch tip because its local changes or
 * untracked files would be overwritten: the worktree stays as it was and `tipSha` is its HEAD, the sha the
 * session starts on until a Discard re-detaches it.
 */
export type ThreadWorktreeResult =
  | { ok: true; worktree: string; tipSha: string; stale: boolean }
  | { ok: false; reason: string };

/** The repository a thread belongs to; a caller may name it instead of a commit author. */
export interface ThreadRepoIdentity {
  readonly owner: string;
  readonly repo: string;
}

/** What a fresh clone records as its author: the job's `gitIdentity`, or the repository it belongs to. */
export type ThreadWorktreeIdentity = GitIdentity | ThreadRepoIdentity;

export interface PrepareThreadWorktreeInput {
  readonly git: Git;
  readonly mutex: Pick<RepoMutex, 'acquire'>;
  readonly repoKey: string;
  readonly repoDir: string;
  readonly cloneUrl: string;
  readonly identity: ThreadWorktreeIdentity;
  readonly credentialHelper?: string | null;
  readonly homeDir: string;
  readonly threadId: string;
  readonly baseRef: string;
  readonly feature: string;
  /**
   * US-011: the worktree's own directory. Absent, the thread's single `threads/<id>/wt`, and `thread.json` records
   * the clone this worktree belongs to. A PROJECT session's worktree lives under `threads/<id>/project/worktrees`
   * instead and its `thread.json` is written by `prepareProjectWorktrees` for every worktree at once, so none is
   * written here. The caller builds the path (`threadProjectWorktreeDir`), which checks both of its segments.
   */
  readonly dir?: string;
  /** review-1118 US-001: test-only; the daemon's value, so a spec's `file://` origin can be cloned. */
  readonly allowLocalCloneUrls?: boolean;
  /**
   * US-006 (R-L4): aborted when the open that asked for this worktree is cancelled — the clone and the fetch of the
   * refresh stop with it, instead of running to the end for a turn that is over.
   */
  readonly signal?: AbortSignal;
}

export interface PruneArchivedThreadsInput {
  /** The clone a pruned thread's worktree is registered in; absent, the thread directory still goes. */
  readonly git?: Git;
  readonly homeDir: string;
  /**
   * US-011: the runner's workspace root. A PROJECT worktree entry whose `repoDir` is not under it is skipped and
   * logged, never handed to git.
   */
  readonly workspaceRoot: string;
  readonly threadIds: readonly string[];
  readonly activeThreadIds: readonly string[];
  /** Where a skipped `thread.json` entry is reported; the prune runs headless and says why it left one alone. */
  readonly log: Pick<Logger, 'warn'>;
}

const LOCK_REASON = 'koda-thread';
/** `placeWorktree` locks every worktree, and git withdraws a locked worktree only with `--force` twice. */
const FORCE_LOCKED = ['--force', '--force'] as const;
const REF_LOCK_ERROR = /cannot lock ref|unable to lock/;
/** `createGit` forces `LC_ALL=C`, so git's refusal to overwrite local changes or untracked files reads the same everywhere. */
const WOULD_BE_OVERWRITTEN = /would be overwritten/;

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

const isClone = (repoDir: string): Promise<boolean> => exists(join(repoDir, '.git'));

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** `createGit` SIGKILLs a child at its timeout; 128 + SIGKILL is the exit code the result then carries. */
const KILLED_EXIT_CODE = 137;

/** Git could not start (a spawn failure) or never reached a verdict (SIGKILL at the timeout). */
export function isOperationalFailure(error: unknown): boolean {
  if (error instanceof GitError) return error.result.code === KILLED_EXIT_CODE;
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string';
}

/**
 * A sha, or null when git ran and refused the ref — a fact about the clone, not a failure. A git that
 * could not run at all keeps its error, so the caller maps it through `reasonFromError`.
 */
export async function refSha(git: Git, repoDir: string, ref: string): Promise<string | null> {
  const sha = await git.ok(['rev-parse', '--verify', '--end-of-options', ref], { cwd: repoDir })
    .catch((error: unknown): null => {
      if (isOperationalFailure(error)) throw error;
      return null;
    });
  return sha?.trim() || null;
}

export type Tip = { readonly ok: true; readonly sha: string } | { readonly ok: false; readonly reason: string };

/** Design §2 step 3, in `resolveRef`'s order: the local feature branch, then origin/<baseRef>, then the ref itself. */
export async function resolveTip(git: Git, repoDir: string, feature: string, baseRef: string): Promise<Tip> {
  const local = await refSha(git, repoDir, `refs/heads/feat/${feature}`);
  if (local) return { ok: true, sha: local };
  if (!GIT_REF_RE.test(baseRef)) return { ok: false, reason: 'checkout: invalid ref' };
  const remote = await refSha(git, repoDir, `refs/remotes/origin/${baseRef}`);
  if (remote) return { ok: true, sha: remote };
  const other = await refSha(git, repoDir, `${baseRef}^{commit}`);
  return other ? { ok: true, sha: other } : { ok: false, reason: 'checkout: ref not found' };
}

/** A concurrent fetch holds the ref lock; one retry rides it out (D86 keeps the rest of the rules unchanged). */
async function fetchOrigin(git: Git, repoDir: string, credentialHelper: string | null, signal?: AbortSignal): Promise<void> {
  const args = ['fetch', 'origin'];
  // US-006: both attempts carry the open's signal; an aborted open kills the fetch rather than waiting it out.
  const options = { cwd: repoDir, credentialHelper, ...(signal === undefined ? {} : { signal }) };
  const first = await git.run(args, options);
  if (first.code === 0) return;
  if (!REF_LOCK_ERROR.test(first.stderr)) throw new GitError(args, first);
  const retry = await git.run(args, options);
  if (retry.code !== 0) throw new GitError(args, retry);
}

/** Only a path's dirname can be realpathed: a registered worktree whose directory is gone still has one. */
async function normalizeWorktreePath(path: string): Promise<string> {
  const absolute = resolve(path);
  const parent = await realpath(dirname(absolute)).catch(() => dirname(absolute));
  return join(parent, basename(absolute));
}

async function listWorktrees(git: Git, repoDir: string): Promise<Set<string>> {
  const listed = await git.run(['worktree', 'list', '--porcelain'], { cwd: repoDir });
  if (listed.code !== 0) throw new GitError(['worktree', 'list', '--porcelain'], listed);
  const paths = listed.stdout.split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
  return new Set(await Promise.all(paths.map(normalizeWorktreePath)));
}

/** Where a worktree ended up: at the tip, or stale on its own HEAD because the tip would overwrite local work. */
export type WorktreePlacement =
  | { readonly ok: true; readonly tipSha: string; readonly stale: boolean }
  | { readonly ok: false; readonly reason: string };

/**
 * Design §2 step 5: register the worktree, keep it locked, and detach it at the tip. A checkout that git refuses
 * because local changes or untracked files would be overwritten leaves the worktree untouched and reports its
 * HEAD as a stale start; any other refusal is a conflict.
 */
/**
 * #702 R-L1: whether `path` is a directory holding something, without following a symlink. An empty directory or a
 * file is a leftover of a failed add, not work, and both the prune and the prepare treat it as absent.
 */
export async function isNonEmptyDir(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) return false;
    return (await readdir(path)).length > 0;
  } catch {
    return false;
  }
}

async function placeWorktree(git: Git, repoDir: string, wt: string, tipSha: string): Promise<WorktreePlacement> {
  const registered = await listWorktrees(git, repoDir);
  const key = await normalizeWorktreePath(wt);
  const present = await exists(wt);
  if (registered.has(key) && !present) await git.ok(['worktree', 'remove', ...FORCE_LOCKED, wt], { cwd: repoDir });
  if (!registered.has(key) || !present) {
    // #702 R-L1: a directory the clone no longer registers (the clone was wiped or re-cloned) may still hold work
    // nobody published. It is moved aside next to the worktree, never deleted; the archive prune removes it with the
    // thread. An empty one is simply removed.
    if (present && !registered.has(key) && await isNonEmptyDir(wt)) {
      // A hidden sibling, so an agent listing its tree does not wander into a checkout whose gitdir is gone.
      await rename(wt, join(dirname(wt), `.${basename(wt)}.orphaned-${Date.now()}`));
    }
    await rm(wt, { recursive: true, force: true });
    await git.ok(['worktree', 'add', '--detach', '--lock', '--reason', LOCK_REASON, wt, tipSha], { cwd: repoDir });
  }
  const checkout = await git.run(['checkout', '--detach', tipSha], { cwd: wt });
  if (checkout.code === 0) return { ok: true, tipSha, stale: false };
  if (!WOULD_BE_OVERWRITTEN.test(checkout.stderr)) return { ok: false, reason: 'worktree_conflict' };
  const head = (await git.ok(['rev-parse', 'HEAD'], { cwd: wt })).trim();
  return { ok: true, tipSha: head, stale: true };
}

/** One worktree a PROJECT thread's `thread.json` records: the repository, its shared clone and the worktree itself. */
export interface ThreadMetaWorktree {
  readonly repoId: string;
  readonly repoDir: string;
  readonly dir: string;
  readonly lastUsedAt?: number;
}

/**
 * US-011: what `thread.json` holds. A REPO thread names the one clone its worktree is registered in (`repoDir`), a
 * PROJECT thread lists every worktree it has (`worktrees`), each with the clone it is registered in.
 */
export interface ThreadMeta {
  readonly repoDir?: string;
  readonly worktrees?: readonly ThreadMetaWorktree[];
}

/** `thread.json` written through a temp file in the same directory and renamed, so no reader sees half a file. */
async function writeMetaFile(homeDir: string, threadId: string, meta: Record<string, unknown>): Promise<void> {
  const path = threadMetaPath(homeDir, threadId);
  await moveThreadRecord(homeDir, threadId);
  await mkdir(threadRecordDir(homeDir, threadId), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(meta));
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeThreadMeta(homeDir: string, threadId: string, meta: ThreadMeta): Promise<void> {
  await writeMetaFile(homeDir, threadId, meta as Record<string, unknown>);
}

/**
 * US-011: `thread.json` as read back, for the prune pass. Anything unreadable, unparseable or not an object is null —
 * a thread with no metadata has no registered worktree to withdraw. Throws when the record cannot be moved into place.
 */
export async function readThreadMeta(homeDir: string, threadId: string): Promise<Record<string, unknown> | null> {
  await moveThreadRecord(homeDir, threadId);
  const meta = await readJson(threadMetaPath(homeDir, threadId));
  return typeof meta === 'object' && meta !== null && !Array.isArray(meta) ? meta as Record<string, unknown> : null;
}

/** The worktree entries a `thread.json` object lists, parsed the way the prune parses them. */
function metaWorktrees(meta: Record<string, unknown> | null): ThreadMetaWorktree[] {
  const entries = meta?.['worktrees'];
  if (!Array.isArray(entries)) return [];
  return entries.map(metaWorktree).filter((entry): entry is ThreadMetaWorktree => entry !== null);
}

/**
 * branch fix B2: a thread's `thread.json` read-modify-write, one writer at a time per (home, thread) and written
 * atomically. Every writer merges what is on disk at its turn, so a concurrent `koda_open_worktree` and a session
 * start (or two opens) cannot overwrite each other's registrations, and a registration this writer does not name
 * survives — the archive prune can always withdraw what `thread.json` still names.
 */
const metaLocks = new RepoMutex();

export async function updateThreadWorktrees(
  homeDir: string,
  threadId: string,
  mutate: (current: readonly ThreadMetaWorktree[]) => readonly ThreadMetaWorktree[],
): Promise<void> {
  // The lock key is the file it guards: two homes or two threads never wait on each other.
  const release = await metaLocks.acquire(`${resolve(homeDir)}\u0000${threadId}`);
  try {
    const meta = await readThreadMeta(homeDir, threadId);
    const worktrees = mutate(metaWorktrees(meta));
    const repoDir = meta?.['repoDir'];
    await writeMetaFile(homeDir, threadId, {
      ...(meta ?? {}),
      ...(typeof repoDir === 'string' ? { repoDir } : {}),
      worktrees,
    });
  } finally {
    release();
  }
}

/** Record a completed PROJECT turn for each repository in its assignment, without dropping unrelated registrations. */
export async function stampProjectWorktreeUse(
  homeDir: string, threadId: string, repoIds: readonly string[], lastUsedAt: number,
): Promise<void> {
  const assigned = new Set(repoIds);
  await updateThreadWorktrees(homeDir, threadId, (entries) =>
    entries.map((entry) => assigned.has(entry.repoId) ? { ...entry, lastUsedAt } : entry),
  );
}

/** `ensureClone` writes `user.name` / `user.email`; a repository identity carries no commit author. */
function commitIdentity(identity: ThreadWorktreeIdentity): GitIdentity | undefined {
  return 'email' in identity ? { name: identity.name, email: identity.email } : undefined;
}

/**
 * Design §2 step 1: a missing clone is created under the repository mutex, an existing one is left alone —
 * neither its `user.*` nor its `credential.helper` configuration is rewritten (D85).
 * US-006: the clone carries the open's signal, so a cancelled open stops cloning and releases the mutex.
 */
async function ensureRepoClone(input: PrepareThreadWorktreeInput, credentialHelper: string | null): Promise<void> {
  if (await isClone(input.repoDir)) return;
  const release = await input.mutex.acquire(input.repoKey);
  try {
    if (!(await isClone(input.repoDir))) {
      await ensureClone(input.git, {
        repoDir: input.repoDir, cloneUrl: input.cloneUrl, identity: commitIdentity(input.identity), credentialHelper,
        allowLocalCloneUrls: input.allowLocalCloneUrls === true,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    }
  } finally {
    release();
  }
}

/** Design §2 steps 1-5: refresh the clone, then hand the thread its own locked, detached worktree. */
export async function prepareThreadWorktree(input: PrepareThreadWorktreeInput): Promise<ThreadWorktreeResult> {
  const feature = assertFeature(input.feature);
  const threadId = assertSegment('threadId', input.threadId);
  const credentialHelper = input.credentialHelper ?? null;
  try {
    await moveThreadRecord(input.homeDir, threadId);
    await ensureRepoClone(input, credentialHelper);
    await fetchOrigin(input.git, input.repoDir, credentialHelper, input.signal);
    const tip = await resolveTip(input.git, input.repoDir, feature, input.baseRef);
    if (!tip.ok) return { ok: false, reason: tip.reason };
    const wt = input.dir ?? threadWorktreeDir(input.homeDir, threadId);
    // A PROJECT worktree's metadata is the session's list, written once by `prepareProjectWorktrees`.
    if (input.dir === undefined) await writeThreadMeta(input.homeDir, threadId, { repoDir: input.repoDir });
    const placed = await placeWorktree(input.git, input.repoDir, wt, tip.sha);
    return placed.ok ? { ok: true, worktree: wt, tipSha: placed.tipSha, stale: placed.stale } : { ok: false, reason: placed.reason };
  } catch (error) {
    return { ok: false, reason: error instanceof ThreadRecordsError ? error.message : reasonFromError(error) };
  }
}

/** `thread.json` names the clone a REPO thread's worktree is registered in. */
async function cloneRepoDir(meta: Record<string, unknown> | null): Promise<string | null> {
  const repoDir = meta?.repoDir;
  if (typeof repoDir !== 'string' || !isAbsolute(repoDir) || !(await isClone(repoDir))) return null;
  return repoDir;
}

/** True only when `candidate` is strictly inside `root`: an entry naming a directory outside it is never withdrawn. */
function isUnder(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

/**
 * Withdraw one worktree registration from the clone it is registered in: registered worktrees go before their
 * directory, because git cannot remove a worktree whose path is already gone. A git refusal is a verdict about the
 * clone and is raised, never discarded: the caller keeps the thread for the next pass instead of deleting a
 * directory git still claims.
 */
async function withdrawOne(git: Git, repoDir: string, worktree: string): Promise<void> {
  if (!(await listWorktrees(git, repoDir)).has(await normalizeWorktreePath(worktree))) return;
  const args = ['worktree', 'remove', ...FORCE_LOCKED, worktree];
  const result = await git.run(args, { cwd: repoDir });
  if (result.code !== 0) throw new GitError(args, result);
}

/**
 * US-011: whether `dir` is a registered worktree of the clone at `repoDir`. A missing clone registers nothing, so
 * that is answered without running git; a git that cannot be read is raised, because "git said nothing" is not "no".
 */
export async function worktreeRegistered(git: Git, repoDir: string, dir: string): Promise<boolean> {
  if (!(await isClone(repoDir))) return false;
  return (await listWorktrees(git, repoDir)).has(await normalizeWorktreePath(dir));
}

/**
 * US-011 (F1): withdraw the worktree registered at `dir` from the clone at `repoDir`, when it is registered there.
 * Returns whether a registration was withdrawn; a git refusal is raised for the caller to decide what to record.
 */
export async function withdrawThreadWorktree(git: Git, repoDir: string, dir: string): Promise<boolean> {
  if (!(await worktreeRegistered(git, repoDir, dir))) return false;
  await withdrawOne(git, repoDir, dir);
  return true;
}

/** The captured fields of a PROJECT worktree entry of `thread.json`, or null when the entry is not one. */
function metaWorktree(entry: unknown): ThreadMetaWorktree | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
  const { repoId, repoDir, dir, lastUsedAt } = entry as Record<string, unknown>;
  if (typeof repoId !== 'string' || typeof repoDir !== 'string' || typeof dir !== 'string') return null;
  return { repoId, repoDir, dir, ...(typeof lastUsedAt === 'number' ? { lastUsedAt } : {}) };
}

/** US-011: a PROJECT thread's worktrees, each withdrawn from the clone it names. */
async function withdrawProjectWorktrees(
  input: PruneArchivedThreadsInput, git: Git, threadId: string, entries: unknown,
): Promise<void> {
  if (!Array.isArray(entries)) return;
  const workspaceRoot = resolve(input.workspaceRoot);
  const worktreesDir = threadProjectWorktreesDir(input.homeDir, threadId);
  for (const raw of entries) {
    const entry = metaWorktree(raw);
    if (entry === null) {
      input.log.warn('thread prune: skipped a malformed worktree entry', { threadId });
      continue;
    }
    // Both paths come from a file on disk: an entry outside the workspace, or outside this thread's worktrees
    // directory, is skipped and logged rather than handed to git.
    if (!isAbsolute(entry.repoDir) || !isUnder(workspaceRoot, entry.repoDir)) {
      input.log.warn('thread prune: skipped a worktree entry outside the workspace', { threadId, repoId: entry.repoId });
      continue;
    }
    if (!isAbsolute(entry.dir) || !isUnder(worktreesDir, entry.dir)) {
      input.log.warn('thread prune: skipped a worktree entry outside the thread worktrees directory', { threadId, repoId: entry.repoId });
      continue;
    }
    if (!(await isClone(entry.repoDir))) continue;
    await withdrawOne(git, entry.repoDir, entry.dir);
  }
}

/**
 * Design §2 cleanup: a thread the server no longer reports keeps no worktree registration and no
 * directory — its `thread.json` names the clone to withdraw the registration from, and both its
 * `<homeDir>/threads/<id>` tree and its record folder go. A REPO thread has the one `wt` worktree; a PROJECT thread (US-011)
 * records every worktree it has, and each is withdrawn from its own clone.
 *
 * Every id is attempted: one thread whose registration or directory cannot be withdrawn is kept for the next
 * pass and must not skip the ids after it, so the loop collects failures and re-raises the first at the end.
 */
export async function pruneArchivedThreads(input: PruneArchivedThreadsInput): Promise<void> {
  const active = new Set(input.activeThreadIds);
  const failures: unknown[] = [];
  for (const candidate of input.threadIds) {
    if (active.has(candidate)) continue;
    let threadId: string;
    try {
      threadId = assertSegment('threadId', candidate);
    } catch {
      continue;
    }
    try {
      await moveThreadRecord(input.homeDir, threadId);
    } catch (error) {
      input.log.warn('thread prune: skipped a thread whose records could not be moved', { threadId, error: recordsFailure(error) });
      continue;
    }
    try {
      if (input.git) {
        const meta = await readThreadMeta(input.homeDir, threadId);
        const repoDir = await cloneRepoDir(meta);
        if (repoDir !== null) await withdrawOne(input.git, repoDir, threadWorktreeDir(input.homeDir, threadId));
        await withdrawProjectWorktrees(input, input.git, threadId, meta?.worktrees);
      }
      await rm(threadDirFor(input.homeDir, threadId), { recursive: true, force: true });
      await rm(threadRecordDir(input.homeDir, threadId), { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}
