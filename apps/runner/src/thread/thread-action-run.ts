import type { ThreadAssign, ThreadPublishedPr } from '@nathapp/fleet-protocol';
import type { JobRow } from '../journal/types';
import { repoDirFor } from '../paths/safe-segment';
import type { ThreadRunDeps, ThreadHostDeps, ThreadPublishInput, ThreadPublishResult } from './thread-job-run';
import { publishThreadDocs } from './thread-publish';
import { runThreadPrStep } from './thread-publish-pr';
import { discardThreadChanges, type DiscardThreadChangesInput } from './thread-discard';
import type { ThreadEventWriter } from './thread-event-writer';
import { threadWorktreeDir } from './thread-paths';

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

/** Execute a no-session PUBLISH or DISCARD THREAD job and persist its single result line. */
export async function runThreadAction(input: {
  readonly deps: ThreadActionDependencies;
  readonly row: JobRow;
  readonly thread: ThreadAssign;
  readonly writer: ThreadEventWriter;
  readonly transition: (to: 'UPLOADING' | 'COMPLETED' | 'CANCELLED', reason?: string) => void;
  readonly halted: () => boolean;
  /**
   * US-010: a cancel was requested or the run was halted. A cancel that lands while the PR step is pending makes that
   * step's answer an artefact of the interruption (a cancelled credential acquire reads as `no_credentials`), so the
   * publication reports no line at all and the row ends CANCELLED instead.
   */
  readonly cancelled: () => boolean;
}): Promise<void> {
  const { deps, row, thread, writer } = input;
  /**
   * US-010: the end of a publication a cancel interrupted while its PR step was pending. No result line is written —
   * the step's answer came from the interruption, not from the forge — and the row still ends CANCELLED, as a
   * cancelled live session's does, so it is not left RUNNING with no verdict behind it.
   */
  const cancelledEnd = async (): Promise<void> => {
    const current = deps.journal.getJob(row.jobId, row.leaseEpoch);
    if (current === null || current.doneAt !== null) return;
    await deps.logs.drain(row.jobId, row.leaseEpoch, deps.tuning.logDrainTimeoutMs);
    if (input.halted()) return;
    input.transition('UPLOADING');
    input.transition('CANCELLED', 'cancelled');
    deps.journal.markDone(row.jobId, row.leaseEpoch);
  };
  let reason: string;
  if (thread.action === 'PUBLISH') {
    // US-010: a publish asks for the PR step by carrying its PR body; that is also the only case that reserves the
    // line's PR bytes, so a publish with no PR adds nothing to what it writes.
    const openPr = thread.openPr === true && typeof thread.prBody === 'string';
    let result: ThreadPublishResult;
    try {
      const publish = deps.host.publish ?? publishThreadDocs;
      result = await publish({
        git: deps.host.git, mutex: { acquire: deps.mutex.acquire.bind(deps.mutex), isLocked: deps.mutex.isLocked?.bind(deps.mutex) ?? (() => false) },
        repoKey: row.repoKey, worktree: threadWorktreeDir(deps.host.homeDir, thread.threadId), feature: thread.feature,
        threadId: thread.threadId, title: thread.title ?? thread.feature, identity: row.assign.gitIdentity, mode: thread.mode ?? 'read',
        ...(openPr ? { reservePr: true } : {}),
      } as ThreadPublishInput);
    } catch {
      result = { ok: false, reason: 'git_error' };
    }
    if (input.halted()) return;
    if (!result.ok) {
      // A failed publish writes no PR at all: there is no commit for one to point at.
      writer.publishFailed(result.reason);
      reason = 'publish_failed';
    } else {
      const prBody = openPr ? thread.prBody : undefined;
      let pr: ThreadPublishedPr | undefined;
      if (prBody !== undefined) {
        const outcome = await runThreadPrStep(() => deps.publishPullRequest(prBody));
        // A halted run leaves the row to the server, as it does everywhere else.
        if (input.halted()) return;
        // A cancelled one reports nothing: the PR step's answer describes a step the cancel interrupted.
        if (input.cancelled() || outcome.kind === 'stopped') return cancelledEnd();
        pr = outcome.pr;
      }
      // A PR that failed is still a successful local publication: its error rides on the `published` line.
      reason = writer.published(pr === undefined ? result : { ...result, pr });
    }
  } else {
    let result: ThreadDiscardResult;
    try {
      const discard = deps.host.discard ?? discardThreadChanges;
      result = await discard({
        git: deps.host.git, homeDir: deps.host.homeDir,
        repoDir: repoDirFor(deps.host.workspaceRoot, row.assign.repo.owner, row.assign.repo.name),
        threadId: thread.threadId, feature: thread.feature, baseRef: row.assign.ref,
      });
    } catch {
      result = { ok: false, reason: 'git_error' };
    }
    if (input.halted()) return;
    if (result.ok) { writer.discarded(result.tipSha); reason = 'discarded'; }
    else { writer.discardFailed(result.reason); reason = 'discard_failed'; }
  }
  const current = input.deps.journal.getJob(row.jobId, row.leaseEpoch);
  if (current === null || current.doneAt !== null) return;
  await input.deps.logs.drain(row.jobId, row.leaseEpoch, input.deps.tuning.logDrainTimeoutMs);
  if (input.halted()) return;
  input.transition('UPLOADING');
  input.transition('COMPLETED', reason);
  input.deps.journal.markDone(row.jobId, row.leaseEpoch);
}
