import type { ThreadAssign, ThreadPublishedPr } from '@nathapp/fleet-protocol';
import type { JobRow } from '../journal/types';
import { repoDirFor } from '../paths/safe-segment';
import type { ThreadRunDeps, ThreadHostDeps, ThreadPublishInput, ThreadPublishResult } from './thread-job-run';
import { publishThreadDocs } from './thread-publish';
import { runThreadPrStep } from './thread-publish-pr';
import { discardThreadChanges, type DiscardThreadChangesInput } from './thread-discard';
import type { ThreadEventWriter } from './thread-event-writer';
import { threadProjectWorktreeDir, threadWorktreeDir } from './thread-paths';

export type ThreadDiscardInput = { [K in keyof DiscardThreadChangesInput]: DiscardThreadChangesInput[K] };
export type ThreadDiscardResult = { ok: true; tipSha: string } | { ok: false; reason: string; detail?: string };
export type ThreadActionDependencies = Pick<ThreadRunDeps, 'journal' | 'log' | 'now' | 'sleep' | 'logs' | 'tuning'> & {
  readonly mutex: ThreadRunDeps['mutex'];
  readonly host: ThreadHostDeps;
  /**
   * US-010: this job's PR step, built by the run so both publish paths share one seam and one set of inputs.
   */
  readonly publishPullRequest: (prBody: string) => Promise<ThreadPublishedPr>;
};

/** US-013: the worktree a PUBLISH or DISCARD job addresses, its mutex key, and the repository a PROJECT line names. */
export interface ThreadActionTarget {
  readonly worktree: string;
  readonly repoKey: string;
  /** Set for a PROJECT thread's worktree: the `repoId` its write lines carry. Absent for a REPO thread. */
  readonly repoId?: string;
}

/**
 * US-013: which worktree a PUBLISH or DISCARD job acts on. A PROJECT thread's job names its worktree's repository
 * (`targetRepoId`) and lives in the PROJECT layout, under the job's own repository — the API creates a PUBLISH or
 * DISCARD job on the worktree's repository. A REPO thread keeps the single `threads/<id>/wt`, whether or not the
 * assign also carries a `targetRepoId`: the API sends one on a worktree-capable runner, and a REPO thread never
 * opened a second worktree.
 */
export function threadActionTarget(input: { readonly homeDir: string; readonly thread: ThreadAssign; readonly row: JobRow }): ThreadActionTarget {
  const { thread, row } = input;
  if (thread.kind === 'PROJECT' && typeof thread.targetRepoId === 'string') {
    return {
      worktree: threadProjectWorktreeDir(input.homeDir, thread.threadId, row.assign.repo.owner, row.assign.repo.name),
      repoKey: row.repoKey,
      repoId: thread.targetRepoId,
    };
  }
  return { worktree: threadWorktreeDir(input.homeDir, thread.threadId), repoKey: row.repoKey };
}

/** Execute a no-session PUBLISH or DISCARD THREAD job and persist its single result line. */
export async function runThreadAction(input: {
  readonly deps: ThreadActionDependencies;
  readonly row: JobRow;
  readonly thread: ThreadAssign;
  readonly writer: ThreadEventWriter;
  readonly transition: (to: 'UPLOADING' | 'COMPLETED' | 'CANCELLED', reason?: string) => void;
  readonly halted: () => boolean;
  /**
   * US-005: a cancel was requested or the run was halted. The local commit is the publication this job reports, so a
   * cancel no longer suppresses its line — it only keeps the optional PR step out of it: the step is skipped when the
   * cancel is already set, and its answer is dropped when the cancel arrived before the step returned (a cancelled
   * credential acquire reads as `no_credentials`, which describes the interruption and not the forge).
   */
  readonly cancelled: () => boolean;
}): Promise<void> {
  const { deps, row, thread, writer } = input;
  let reason: string;
  // US-013: the worktree this job acts on, and (for a PROJECT thread) the repository its result line names.
  const target = threadActionTarget({ homeDir: deps.host.homeDir, thread, row });
  if (thread.action === 'PUBLISH') {
    // US-010: a publish asks for the PR step by carrying its PR body; that is also the only case that reserves the
    // line's PR bytes, so a publish with no PR adds nothing to what it writes.
    const openPr = thread.openPr === true && typeof thread.prBody === 'string';
    let result: ThreadPublishResult;
    try {
      const publish = deps.host.publish ?? publishThreadDocs;
      result = await publish({
        git: deps.host.git, mutex: { acquire: deps.mutex.acquire.bind(deps.mutex), isLocked: deps.mutex.isLocked?.bind(deps.mutex) ?? (() => false) },
        repoKey: target.repoKey, worktree: target.worktree, feature: thread.feature,
        threadId: thread.threadId, title: thread.title ?? thread.feature, identity: row.assign.gitIdentity, mode: thread.mode ?? 'read',
        ...(openPr ? { reservePr: true } : {}),
      } as ThreadPublishInput);
    } catch {
      result = { ok: false, reason: 'git_error' };
    }
    if (input.halted()) return;
    if (!result.ok) {
      // A failed publish writes no PR at all: there is no commit for one to point at.
      writer.publishFailed(result.reason, target.repoId);
      reason = 'publish_failed';
    } else {
      const prBody = openPr ? thread.prBody : undefined;
      let pr: ThreadPublishedPr | undefined;
      // US-005: the PR step is optional work on top of a commit that already happened. A cancel that is already set
      // skips it — there is nobody left to open a PR for — and the publication still reports its commit.
      if (prBody !== undefined && !input.cancelled()) {
        const outcome = await runThreadPrStep(() => deps.publishPullRequest(prBody));
        // A halted run leaves the row to the server, as it does everywhere else.
        if (input.halted()) return;
        // US-005: a cancel seen by the time the step returned taints its answer (an interrupted credential acquire
        // reads as `no_credentials`), so the line reports the commit without a `pr`.
        if (outcome.kind === 'pr' && !input.cancelled()) pr = outcome.pr;
      }
      // A PR that failed is still a successful local publication: its error rides on the `published` line.
      reason = writer.published({
        ...result,
        ...(pr === undefined ? {} : { pr }),
        ...(target.repoId === undefined ? {} : { repoId: target.repoId }),
      });
    }
  } else {
    let result: ThreadDiscardResult;
    try {
      const discard = deps.host.discard ?? discardThreadChanges;
      result = await discard({
        git: deps.host.git, homeDir: deps.host.homeDir,
        repoDir: repoDirFor(deps.host.workspaceRoot, row.assign.repo.owner, row.assign.repo.name),
        threadId: thread.threadId, feature: thread.feature, baseRef: row.assign.ref, worktree: target.worktree,
      });
    } catch {
      result = { ok: false, reason: 'git_error' };
    }
    if (input.halted()) return;
    if (result.ok) { writer.discarded(result.tipSha, target.repoId); reason = 'discarded'; }
    else { writer.discardFailed(result.reason, target.repoId); reason = 'discard_failed'; }
  }
  const current = input.deps.journal.getJob(row.jobId, row.leaseEpoch);
  if (current === null || current.doneAt !== null) return;
  await input.deps.logs.drain(row.jobId, row.leaseEpoch, input.deps.tuning.logDrainTimeoutMs);
  if (input.halted()) return;
  input.transition('UPLOADING');
  input.transition('COMPLETED', reason);
  input.deps.journal.markDone(row.jobId, row.leaseEpoch);
}
