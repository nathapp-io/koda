import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { DoneWorktree, RemovedWorktree, WorktreeRemovalReason } from '@nathapp/fleet-protocol';
import { errorMessage } from '../errors';
import { GitError, type Git } from '../executor/git';
import type { Logger } from '../logger';
import { assertFeature, assertSegment, PathError } from '../paths/safe-segment';
import type { RepoMutex } from '../supervisor/repo-mutex';
import { threadProjectWorktreesDir, threadRecordsRoot } from './thread-paths';
import { recordsFailure } from './thread-records';
import { worktreeIsSafe } from './thread-worktree-cleanup';
import {
  readThreadMeta, refSha, updateThreadWorktrees, withdrawThreadWorktree, worktreeRegistered, type ThreadMetaWorktree,
  isNonEmptyDir,
} from './thread-worktree';

export interface PruneThreadWorktreesInput {
  readonly git: Git;
  readonly homeDir: string;
  readonly workspaceRoot: string;
  readonly mutex: Pick<RepoMutex, 'acquire' | 'isLocked'>;
  readonly doneWorktrees: readonly DoneWorktree[];
  /** Retained sync pages are hints only; recheck current server eligibility before withdrawing a done worktree. */
  readonly confirmDoneWorktree?: (worktree: DoneWorktree) => Promise<boolean>;
  readonly archivedThreadIds: readonly string[];
  /** Read again under each clone's key, so a session assigned during the pass is never touched. */
  readonly currentActiveThreadIds: () => ReadonlySet<string>;
  readonly idleTtlMs: number;
  readonly nowMs: number;
  readonly log: Pick<Logger, 'warn'>;
  /** #702 R-M1: aborted when the runner stops; the pass examines no further entry. */
  readonly signal?: AbortSignal;
}

export interface PruneThreadWorktreesResult {
  readonly removed: readonly RemovedWorktree[];
  /** Clone directories a worktree was removed from in this pass. */
  readonly clones: readonly string[];
}

interface EntryContext {
  readonly threadId: string;
  readonly entry: ThreadMetaWorktree;
  readonly workspaceRoot: string;
  readonly done: DoneWorktree | undefined;
  readonly removed: RemovedWorktree[];
  readonly clones: Set<string>;
}

interface LocalBranch {
  readonly ref: string;
  readonly sha: string;
}

const doneKey = (threadId: string, repoId: string): string => `${threadId}\u0000${repoId}`;

/** Only ENOENT proves the directory is gone; a permission or I/O error is raised so the entry is kept. */
async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

/** True only when `candidate` is strictly inside `root`, as the archive prune checks before touching a path. */
function isUnder(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

/** The captured fields of a `thread.json` worktree entry, or null when the entry is not one (as `metaWorktree`). */
function metaWorktree(entry: unknown): ThreadMetaWorktree | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
  const { repoId, repoDir, dir, lastUsedAt } = entry as Record<string, unknown>;
  if (typeof repoId !== 'string' || typeof repoDir !== 'string' || typeof dir !== 'string') return null;
  return { repoId, repoDir, dir, ...(typeof lastUsedAt === 'number' ? { lastUsedAt } : {}) };
}

/** The threads with a record folder this runner could have written; a foreign name is not one. */
async function threadIds(homeDir: string): Promise<string[]> {
  const entries = await readdir(threadRecordsRoot(homeDir), { withFileTypes: true })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      ids.push(assertSegment('threadId', entry.name));
    } catch {
      // A directory this runner did not name holds no thread metadata it can trust.
    }
  }
  return ids.sort();
}

/**
 * The clone key publish uses: `owner/name` of the worktree's own directory under the thread's worktrees
 * directory (`threads/<id>/project/worktrees/<owner>/<name>`), which is the key a publish or a job holds.
 */
function cloneKey(worktreesDir: string, dir: string): string {
  const parts = relative(resolve(worktreesDir), resolve(dir)).split(sep);
  if (parts.length < 2) throw new PathError('invalid worktree path');
  parts.forEach((part) => assertSegment('worktree path', part));
  return parts.join('/');
}

/** Whether the clone's `refs/heads/feat/<feature>` may go: at the worktree's HEAD, or contained by an origin ref. */
async function branchToDelete(git: Git, repoDir: string, dir: string, feature: string): Promise<LocalBranch | null> {
  const ref = `refs/heads/feat/${assertFeature(feature)}`;
  const sha = await refSha(git, repoDir, ref);
  if (sha === null) return null;
  const head = await refSha(git, dir, 'HEAD');
  if (head === sha) return { ref, sha };
  const args = ['for-each-ref', '--contains', sha, 'refs/remotes/origin'];
  const containing = await git.run(args, { cwd: repoDir });
  if (containing.code !== 0) throw new GitError(args, containing);
  return containing.stdout.trim().length > 0 ? { ref, sha } : null;
}

/** The old sha is passed so a ref that moved concurrently fails the update instead of being deleted. */
async function deleteBranch(
  input: PruneThreadWorktreesInput, threadId: string, repoId: string, repoDir: string, branch: LocalBranch,
): Promise<void> {
  const result = await input.git.run(['update-ref', '-d', branch.ref, branch.sha], { cwd: repoDir });
  if (result.code !== 0) {
    input.log.warn('thread worktree branch delete failed', {
      threadId, repoId, ref: branch.ref, exitCode: result.code,
    });
  }
}

async function dropEntry(input: PruneThreadWorktreesInput, threadId: string, repoId: string): Promise<void> {
  await updateThreadWorktrees(input.homeDir, threadId, (entries) => entries.filter((item) => item.repoId !== repoId));
}

/** A registration whose directory is gone is history only: drop it and count it as an idle removal. */
async function recordMissing(input: PruneThreadWorktreesInput, ctx: EntryContext): Promise<void> {
  // #702 R-L1: a directory its clone no longer registers (the clone was wiped or re-cloned) may still hold work. Its
  // entry stays, so nothing reports it removed and the next session's prepare moves it aside instead of losing it.
  // An empty directory (or a stray file) is a failed add's leftover, not work: it is dropped as before.
  if (await isNonEmptyDir(ctx.entry.dir)) {
    input.log.warn('thread prune: kept a worktree directory its clone no longer registers', {
      threadId: ctx.threadId, repoId: ctx.entry.repoId, dir: ctx.entry.dir,
    });
    return;
  }
  await dropEntry(input, ctx.threadId, ctx.entry.repoId);
  ctx.removed.push({ threadId: ctx.threadId, repoId: ctx.entry.repoId, reason: 'idle' });
}

async function withdraw(
  input: PruneThreadWorktreesInput, ctx: EntryContext, reason: WorktreeRemovalReason, branch: LocalBranch | null = null,
): Promise<void> {
  const { threadId, entry } = ctx;
  const withdrawn = await withdrawThreadWorktree(input.git, entry.repoDir, entry.dir);
  if (!withdrawn) {
    await recordMissing(input, ctx);
    return;
  }
  if (branch !== null) await deleteBranch(input, threadId, entry.repoId, entry.repoDir, branch);
  await dropEntry(input, threadId, entry.repoId);
  ctx.removed.push({ threadId, repoId: entry.repoId, reason });
  ctx.clones.add(entry.repoDir);
}

/** Design §6.8: done removal, then idle removal, a migration grace stamp and keeping the rest. */
async function pruneEntryUnderKey(input: PruneThreadWorktreesInput, ctx: EntryContext): Promise<void> {
  const { threadId, entry, done } = ctx;
  if (!(await pathExists(entry.dir)) || !(await worktreeRegistered(input.git, entry.repoDir, entry.dir))) {
    await recordMissing(input, ctx);
    return;
  }

  if (done !== undefined && await worktreeIsSafe(input.git, entry.dir, done.headSha)) {
    // Read the branch before the withdrawal: the worktree's HEAD is gone with it.
    const branch = await branchToDelete(input.git, entry.repoDir, entry.dir, done.feature);
    // Pages can be hours old. Check after local safety/branch reads, immediately before the destructive command.
    // A failed/unsupported API call throws and leaves this entry alone; it never authorizes a fallback removal.
    if (input.confirmDoneWorktree && !(await input.confirmDoneWorktree(done))) return;
    if (input.currentActiveThreadIds().has(threadId)) return;
    await withdraw(input, ctx, 'pr_done', branch);
    return;
  }

  if (entry.lastUsedAt === undefined) {
    // Written by an older runner: start its idle clock now instead of treating it as idle since the epoch.
    await updateThreadWorktrees(input.homeDir, threadId, (entries) =>
      entries.map((item) => (item.repoId === entry.repoId ? { ...item, lastUsedAt: input.nowMs } : item)));
    return;
  }
  if (input.nowMs - entry.lastUsedAt <= input.idleTtlMs) return;
  // Idle safety never takes the API's headSha: a done worktree's PR head exception is for done removal only.
  if (!(await worktreeIsSafe(input.git, entry.dir))) return;
  // Review R-L3: as on the done path, re-read the live threads right before the destructive command; a session
  // assigned while the safety checks ran would otherwise start on a directory this pass removes.
  if (input.currentActiveThreadIds().has(threadId)) return;
  await withdraw(input, ctx, 'idle');
}

async function pruneEntry(input: PruneThreadWorktreesInput, ctx: EntryContext): Promise<void> {
  const { threadId, entry } = ctx;
  const worktreesDir = threadProjectWorktreesDir(input.homeDir, threadId);
  // Both paths come from a file on disk: an entry outside the workspace, or outside this thread's worktrees
  // directory, is skipped and logged rather than handed to git (the archive prune's containment checks).
  if (!isAbsolute(entry.repoDir) || !isUnder(ctx.workspaceRoot, entry.repoDir)) {
    input.log.warn('thread prune: skipped a worktree entry outside the workspace', { threadId, repoId: entry.repoId });
    return;
  }
  if (!isAbsolute(entry.dir) || !isUnder(worktreesDir, entry.dir)) {
    input.log.warn('thread prune: skipped a worktree entry outside the thread worktrees directory', { threadId, repoId: entry.repoId });
    return;
  }
  const key = cloneKey(worktreesDir, entry.dir);
  if (input.mutex.isLocked(key)) return;
  const release = await input.mutex.acquire(key);
  try {
    if (input.currentActiveThreadIds().has(threadId)) return;
    await pruneEntryUnderKey(input, ctx);
  } finally {
    release();
  }
}

/**
 * US-007: Design §6.8's removal pass over every non-archived thread's `thread.json` worktrees. Each entry is
 * handled under its clone's `<owner>/<name>` key (the one publish and jobs hold), so a live session's worktree is
 * never touched; an entry whose key is already held is left for the next pass instead of waited for. A failure on
 * one entry is logged and the pass continues with the next.
 */
export async function pruneThreadWorktrees(input: PruneThreadWorktreesInput): Promise<PruneThreadWorktreesResult> {
  const archived = new Set(input.archivedThreadIds);
  const done = new Map<string, DoneWorktree>();
  for (const item of input.doneWorktrees) done.set(doneKey(item.threadId, item.repoId), item);
  const removed: RemovedWorktree[] = [];
  const clones = new Set<string>();
  const workspaceRoot = resolve(input.workspaceRoot);

  for (const threadId of await threadIds(input.homeDir)) {
    if (archived.has(threadId)) continue;
    let meta: Record<string, unknown> | null;
    try {
      meta = await readThreadMeta(input.homeDir, threadId);
    } catch (error) {
      input.log.warn('thread worktree prune: skipped a thread whose records could not be moved', {
        threadId, error: recordsFailure(error),
      });
      continue;
    }
    const raw = meta?.['worktrees'];
    if (!Array.isArray(raw)) continue;
    for (const candidate of raw as readonly unknown[]) {
      if (input.signal?.aborted) return { removed, clones: [...clones] };
      const entry = metaWorktree(candidate);
      if (entry === null) {
        input.log.warn('thread prune: skipped a malformed worktree entry', { threadId });
        continue;
      }
      const ctx: EntryContext = {
        threadId, entry, workspaceRoot, removed, clones,
        done: done.get(doneKey(threadId, entry.repoId)),
      };
      try {
        await pruneEntry(input, ctx);
      } catch (error) {
        input.log.warn('thread worktree prune failed', { threadId, repoId: entry.repoId, error: errorMessage(error) });
      }
    }
  }
  return { removed, clones: [...clones] };
}
