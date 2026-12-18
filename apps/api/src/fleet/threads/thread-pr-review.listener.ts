import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { ThreadPublishedPr } from '../common/thread-jobs';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import { FleetDispatchException } from '../jobs/fleet-dispatch.exception';
import { runAsSystemWriter } from '../../action-context/action-context';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { PrDispatchAccessService } from '../reviews/pr-dispatch-access.service';
import { THREAD_SPEC_PUBLISHED, type ThreadSpecPublishedEvent } from './ingest/thread-spec-published.event';
import { ThreadsService } from './threads.service';

/** A published PR line that carries a PR: the `{ url, number, created }` half of `ThreadPublishedPr`. */
type PublishedPr = Extract<ThreadPublishedPr, { url: string }>;

/**
 * thread-publish-pr US-005: starts one bot review after a thread's first draft PR is published.
 *
 * The runner pushes and opens the PR (approach A); the API starts the review once it records that publication.
 * The event is emitted after the ingest transaction commits, so the dispatch below never runs inside it — a 409
 * from the active-job index must not poison an ingest transaction (the `ScheduleTicker` rule).
 *
 * Eligibility is the thread's FIRST recorded PR: the line carries a PR and the thread had no PR number before it
 * (`previousPrNumber` is null). A line that reports a failed PR does not consume that first review, and a second
 * publication of the same PR is not a first one — so `created: false` (an already-open PR) still starts the one
 * review. The review belongs to the publisher, so it is dispatched as the principal that asked for the PR.
 *
 * The listener never throws: the ingest that emitted the event has already committed, and its own error handling
 * would only log. US-006 turns the skip cases into the thread's `prReviewError`.
 */
@Injectable()
@SystemWriter('system.thread-pr-review.dispatch')
export class ThreadPrReviewListener {
  private readonly logger = new Logger(ThreadPrReviewListener.name);

  constructor(
    private readonly threads: ThreadsService,
    private readonly access: PrDispatchAccessService,
    private readonly jobs: FleetJobsService,
  ) {}

  @OnEvent(THREAD_SPEC_PUBLISHED)
  async onThreadSpecPublished(event: ThreadSpecPublishedEvent): Promise<void> {
    const pr = publishedPr(event);
    if (pr === null || event.previousPrNumber !== null) return;
    try {
      await runAsSystemWriter(this, () => this.dispatch(event.threadId, pr.number, event.repoId));
    } catch (error) {
      // A system-writer audit failure must not roll back the already-committed publication.
      this.warn(event.threadId, pr.number, error);
    }
  }

  /** Reads the context, rechecks the publisher, dispatches the review and links the job on the thread. */
  private async dispatch(threadId: string, prNumber: number, repoId: string): Promise<void> {
    let failure: unknown;
    try {
      const context = await this.threads.prContext(threadId, repoId);
      if (context === null || context.requestedBy === null) {
        await this.recordSafely(threadId, { error: 'not_allowed' }, prNumber, repoId);
        return;
      }
      const requestedBy = context.requestedBy;
      if (context.repoId === null) {
        await this.recordSafely(threadId, { error: 'dispatch_refused' }, prNumber, repoId);
        return;
      }
      if (!(await this.access.mayDispatchOnBehalf(requestedBy, context.projectId))) {
        await this.recordSafely(threadId, { error: 'not_allowed' }, prNumber, repoId);
        return;
      }
      // The publisher's full principal rides along as `onBehalfOf`: `FleetJobsService.dispatch` derives
      // `requestedByType` (and every activity entry's actor type) through `actorTypeFor`, which answers USER for a
      // system writer with no behalf — turning an agent publisher into a user's job.
      const result = await runAsSystemWriter(
        this,
        () => this.jobs.dispatch(
          requestedBy.id,
          context.projectId,
          {
            command: 'REVIEW',
            repoId: context.repoId,
            prNumber,
            profiles: context.autoReviewProfiles,
            maxCostUsd: Number(context.autoReviewMaxCostUsd),
          },
          { auditKey: 'system.thread-pr-review.dispatch' },
        ),
        { onBehalfOf: requestedBy },
      );
      await this.threads.recordPrReview(threadId, { jobId: result.job.id }, repoId);
      return;
    } catch (error) {
      failure = error;
    }

    const outcome = classifyDispatchError(failure);
    if (outcome === 'dispatch_failed') this.warn(threadId, prNumber, failure);
    await this.recordSafely(threadId, { error: outcome }, prNumber, repoId);
  }

  private async recordSafely(threadId: string, update: { error: string }, prNumber: number, repoId: string): Promise<void> {
    try {
      await this.threads.recordPrReview(threadId, update, repoId);
    } catch (error) {
      this.warn(threadId, prNumber, error);
    }
  }

  private warn(threadId: string, prNumber: number, error: unknown): void {
    this.logger.warn(
      `thread ${threadId} PR ${prNumber} review dispatch failed: ${error instanceof Error ? error.constructor.name : 'UnknownError'}`,
    );
  }
}

/** The PR a published line reports, or null when the line carries none or reports a failure instead. */
function publishedPr(event: ThreadSpecPublishedEvent): PublishedPr | null {
  const pr = event.pr;
  return pr !== undefined && 'url' in pr ? pr : null;
}

function classifyDispatchError(error: unknown): 'budget_paused' | 'dispatch_refused' | 'dispatch_failed' {
  if (error instanceof BudgetPausedException) return 'budget_paused';
  if (
    error instanceof ConflictAppException || error instanceof ValidationAppException ||
    error instanceof NotFoundAppException || error instanceof FleetDispatchException
  ) return 'dispatch_refused';
  return 'dispatch_failed';
}
