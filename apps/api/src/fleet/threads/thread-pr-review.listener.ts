import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { ThreadPublishedPr } from '../common/thread-jobs';
import { runAsSystemWriter } from '../../action-context/action-context';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { PrDispatchAccessService } from '../reviews/pr-dispatch-access.service';
import { THREAD_SPEC_PUBLISHED, type ThreadSpecPublishedEvent } from './ingest/thread-spec-published.event';
import type { ThreadPrContext } from './domain/chat-thread.domain';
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
    await runAsSystemWriter(this, () => this.dispatch(event.threadId, pr.number));
  }

  /** Reads the context, rechecks the publisher, dispatches the review and links the job on the thread. */
  private async dispatch(threadId: string, prNumber: number): Promise<void> {
    try {
      const context = await this.threads.prContext(threadId);
      if (!canDispatch(context)) return;
      if (!(await this.access.mayDispatchOnBehalf(context.requestedBy, context.projectId))) return;
      const result = await this.jobs.dispatch(
        context.requestedBy.id,
        context.projectId,
        {
          command: 'REVIEW',
          repoId: context.repoId,
          prNumber,
          profiles: context.autoReviewProfiles,
          maxCostUsd: Number(context.autoReviewMaxCostUsd),
        },
        { auditKey: 'system.thread-pr-review.dispatch' },
      );
      await this.threads.recordPrReview(threadId, { jobId: result.job.id });
    } catch (error) {
      // US-006 classifies these into `prReviewError`; this story only has to stay out of the ingest's way.
      this.logger.warn(
        `thread ${threadId} PR ${prNumber} review dispatch failed: ${error instanceof Error ? error.constructor.name : 'UnknownError'}`,
      );
    }
  }
}

/** The PR a published line reports, or null when the line carries none or reports a failure instead. */
function publishedPr(event: ThreadSpecPublishedEvent): PublishedPr | null {
  const pr = event.pr;
  return pr !== undefined && 'url' in pr ? pr : null;
}

/**
 * Whether a context can carry a dispatch at all: the thread's repo must still exist and the PR must name the
 * principal that asked for it. A context without either is a skip US-006 reports, never a dispatch.
 */
function canDispatch(context: ThreadPrContext | null): context is ThreadPrContext & {
  repoId: string;
  requestedBy: { id: string; type: 'USER' | 'AGENT' };
} {
  return context !== null && context.repoId !== null && context.requestedBy !== null;
}
