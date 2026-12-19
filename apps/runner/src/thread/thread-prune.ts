import { join } from 'node:path';
import type { DoneWorktree, RemovedWorktree } from '@nathapp/fleet-protocol';
import type { Git } from '../executor/git';
import type { Logger } from '../logger';
import type { RepoMutex } from '../supervisor/repo-mutex';
import { systemNow, type Now } from '../time';
import { pruneAndGcClones } from './clone-gc';
import { pruneSkillCache } from './skill-fetch';
import { pruneArchivedThreads } from './thread-worktree';
import { pruneThreadWorktrees } from './thread-worktree-prune';

export interface PruneThreadsInput {
  readonly homeDir: string;
  /** US-011: the runner's workspace root, the only place a pruned PROJECT worktree may sit under. */
  readonly workspaceRoot: string;
  /** The thread ids the server has archived; the latest sync response's list. */
  readonly archivedThreadIds: readonly string[];
  /** `thread.threadId` of every active THREAD row: an archived thread that is still running keeps its assets. */
  readonly activeThreadIds: readonly string[];
  /** The clone to withdraw a pruned thread's worktree registration from; absent, the thread directory still goes. */
  readonly git?: Git;
  /** Where a skipped `thread.json` entry is reported. */
  readonly log: Pick<Logger, 'warn'>;
  readonly now?: Now;
  /** US-008: held while the worktree phase removes an entry, and while its clone is gc'd. */
  readonly mutex: Pick<RepoMutex, 'acquire' | 'isLocked'>;
  /** US-008: the completed worktrees the server listed; the worktree phase removes their safe worktrees. */
  readonly doneWorktrees: readonly DoneWorktree[];
  /** The daemon revalidates retained offers; direct callers may supply a freshly authoritative list. */
  readonly confirmDoneWorktree?: (worktree: DoneWorktree) => Promise<boolean>;
  /** US-008: read again under each worktree's clone key, so a session started mid-pass is never touched. */
  readonly currentActiveThreadIds: () => ReadonlySet<string>;
  /** US-008: how long a worktree no session used may sit before the idle rule removes it (14 days). */
  readonly idleTtlMs: number;
  /** US-008: true when an active journal job holds the clone `owner/name`; its clone is not gc'd. */
  readonly jobHoldsRepo: (repoKey: string) => boolean;
  /** #702 R-M1: aborted when the runner stops; the worktree and clone phases stop between items. */
  readonly signal?: AbortSignal;
  /**
   * Branch fix B2: receives the worktree phase's removals as soon as that phase reports them — before the clone
   * `git worktree prune`/`gc` and the skill-cache prune run. Those phases' failures are re-raised below, so a caller
   * that only read the return value would lose removals whose directories and `thread.json` entries are already gone
   * and could never be rediscovered. The caller's reporting (`housekeepingReport.recordAll`) belongs here.
   */
  readonly onRemoved?: (removed: readonly RemovedWorktree[]) => void;
}

export interface PruneThreadsResult {
  readonly removed: readonly RemovedWorktree[];
}

/**
 * Fleet S5a §3, US-008: one prune pass over the thread assets — the archived threads that are not active, then
 * the worktree removal phase, `git worktree prune` on the clones it touched and `git gc --auto` on the shared
 * clones, and the skill-cache snapshots no run has touched in a month. Called at start and every
 * `pruneIntervalMs`.
 *
 * Every phase always runs: one thread directory that cannot be withdrawn, or a worktree phase that throws, must
 * not starve the phases that follow. The first failure is re-raised, so the caller still reports the pass as
 * failed — and the worktree removals are already delivered to `onRemoved` by then, so removals whose directories and
 * `thread.json` entries are gone are still reported and recorded (branch fix B2).
 */
export async function pruneThreads(input: PruneThreadsInput): Promise<PruneThreadsResult> {
  const failures: unknown[] = [];
  const removed: RemovedWorktree[] = [];
  const now = input.now ?? systemNow;
  // Branch review H1: a pass whose runner is already stopping (or whose start failed) does nothing at all.
  if (input.signal?.aborted) return { removed };
  try {
    await pruneArchivedThreads({
      homeDir: input.homeDir, workspaceRoot: input.workspaceRoot, threadIds: input.archivedThreadIds,
      activeThreadIds: input.activeThreadIds, log: input.log,
      ...(input.git ? { git: input.git } : {}),
    });
  } catch (error) {
    failures.push(error);
  }
  if (input.git) {
    const git = input.git;
    let clones: readonly string[] = [];
    try {
      const result = await pruneThreadWorktrees({
        git, homeDir: input.homeDir, workspaceRoot: input.workspaceRoot, mutex: input.mutex,
        doneWorktrees: input.doneWorktrees, archivedThreadIds: input.archivedThreadIds,
        ...(input.confirmDoneWorktree ? { confirmDoneWorktree: input.confirmDoneWorktree } : {}),
        currentActiveThreadIds: input.currentActiveThreadIds, idleTtlMs: input.idleTtlMs,
        nowMs: now().getTime(), log: input.log,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      removed.push(...result.removed);
      clones = result.clones;
      // Branch fix B2: hand the removals over now, while the pass is still alive. Everything after this point can
      // throw (the clone `prune`/`gc` and the skill-cache prune), and a throw skips the caller's reporting.
      if (result.removed.length > 0) input.onRemoved?.(result.removed);
    } catch (error) {
      failures.push(error);
    }
    try {
      await pruneAndGcClones({
        git, workspaceRoot: input.workspaceRoot, mutex: input.mutex,
        clones, jobHoldsRepo: input.jobHoldsRepo, log: input.log,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      failures.push(error);
    }
  }
  // Branch review M2: an aborted pass ends here; the skill cache waits for the next pass.
  if (input.signal?.aborted) {
    if (failures.length > 0) throw failures[0];
    return { removed };
  }
  try {
    await pruneSkillCache(join(input.homeDir, 'skills'), now());
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) throw failures[0];
  return { removed };
}
