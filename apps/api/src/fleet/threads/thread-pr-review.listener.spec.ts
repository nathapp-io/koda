import { createMock } from '@golevelup/ts-vitest';
import { Reflector } from '@nestjs/core';
import { SYSTEM_WRITER_METADATA, SystemWriter } from '../../permissions/system-writer.decorator';
import type { DispatchResultDto } from '../jobs/dto/fleet-job.dto';
import type { FleetJobsService } from '../jobs/fleet-jobs.service';
import type { PrDispatchAccessService } from '../reviews/pr-dispatch-access.service';
import type { ThreadPrContext } from './domain/chat-thread.domain';
import type { ThreadSpecPublishedEvent } from './ingest/thread-spec-published.event';
import { ThreadPrReviewListener } from './thread-pr-review.listener';
import type { ThreadsService } from './threads.service';

/**
 * US-005: the listener that starts one REVIEW for a thread's first draft PR.
 *
 * It reacts to `THREAD_SPEC_PUBLISHED` after the ingest transaction committed, dispatches on the publisher's
 * behalf — rechecked through `PrDispatchAccessService` — and records the job on the thread. Skip reasons
 * (`not_allowed`, `dispatch_refused`, …) are US-006; here the listener simply does nothing when it cannot
 * dispatch, and never throws.
 */
const URL = 'https://github.com/acme/app/pull/7';

const CONTEXT: ThreadPrContext = {
  projectId: 'p1', repoId: 'r1', autoReviewProfiles: ['fast'], autoReviewMaxCostUsd: '2.5000',
  requestedBy: { id: 'publisher', type: 'USER' },
};

function event(over: Partial<ThreadSpecPublishedEvent> = {}): ThreadSpecPublishedEvent {
  return {
    threadId: 't1', sha: 'a'.repeat(40), paths: ['docs/spec.md'], previousSha: null,
    pr: { url: URL, number: 7, created: true }, previousPrNumber: null,
    ...over,
  };
}

function build(options: { context?: ThreadPrContext | null; allowed?: boolean; dispatch?: () => Promise<DispatchResultDto> } = {}) {
  const threads = createMock<ThreadsService>();
  threads.prContext.mockResolvedValue(options.context === undefined ? CONTEXT : options.context);
  threads.recordPrReview.mockResolvedValue(undefined);
  const access = createMock<PrDispatchAccessService>();
  access.mayDispatchOnBehalf.mockResolvedValue(options.allowed ?? true);
  const jobs = createMock<FleetJobsService>();
  jobs.dispatch.mockImplementation(options.dispatch ?? (async () => ({ job: { id: 'J1' } }) as unknown as DispatchResultDto));
  return { listener: new ThreadPrReviewListener(threads, access, jobs), threads, access, jobs };
}

describe('ThreadPrReviewListener / first-PR review dispatch', () => {
  it('AC-4: decorating a class with @SystemWriter("system.thread-pr-review.dispatch") does not throw', () => {
    class Writer {}
    expect(() => SystemWriter('system.thread-pr-review.dispatch')(Writer)).not.toThrow();
    expect(new Reflector().get(SYSTEM_WRITER_METADATA, Writer)).toBe('system.thread-pr-review.dispatch');
  });

  it('AC-5: passes { auditKey: "system.thread-pr-review.dispatch" } to FleetJobsService.dispatch', async () => {
    const { listener, jobs } = build();
    await listener.onThreadSpecPublished(event());
    expect(jobs.dispatch).toHaveBeenCalledExactlyOnceWith(
      'publisher', 'p1',
      { command: 'REVIEW', repoId: 'r1', prNumber: 7, profiles: ['fast'], maxCostUsd: 2.5 },
      { auditKey: 'system.thread-pr-review.dispatch' },
    );
  });

  it('declares the dispatch system writer key on the class', () => {
    expect(new Reflector().get(SYSTEM_WRITER_METADATA, ThreadPrReviewListener)).toBe('system.thread-pr-review.dispatch');
  });

  it('records the created job id from DispatchResultDto.job.id on the thread', async () => {
    const { listener, threads } = build();
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { jobId: 'J1' });
  });

  it('dispatches only after the publisher is rechecked against the thread project', async () => {
    const { listener, threads, access, jobs } = build();
    await listener.onThreadSpecPublished(event());
    expect(threads.prContext).toHaveBeenCalledExactlyOnceWith('t1');
    expect(access.mayDispatchOnBehalf).toHaveBeenCalledExactlyOnceWith({ id: 'publisher', type: 'USER' }, 'p1');
    expect(threads.prContext.mock.invocationCallOrder[0]).toBeLessThan(access.mayDispatchOnBehalf.mock.invocationCallOrder[0]);
    expect(access.mayDispatchOnBehalf.mock.invocationCallOrder[0]).toBeLessThan(jobs.dispatch.mock.invocationCallOrder[0]);
  });

  it('does not dispatch a line with no pr, or one that carries a pr error', async () => {
    for (const pr of [undefined, { error: 'pr_failed' as const }, { error: 'push_rejected' as const, detail: 'behind' }]) {
      const { listener, jobs } = build();
      await listener.onThreadSpecPublished(event({ pr }));
      expect(jobs.dispatch).not.toHaveBeenCalled();
    }
  });

  it('does not dispatch the thread a second PR line (previousPrNumber is set)', async () => {
    const { listener, jobs } = build();
    await listener.onThreadSpecPublished(event({ previousPrNumber: 7 }));
    expect(jobs.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['a deleted repo', { ...CONTEXT, repoId: null }, true],
    ['a publisher that lost the dispatch key', CONTEXT, false],
    ['a context the repository no longer has', null, true],
  ])('does not dispatch for %s', async (_case, context, allowed) => {
    const { listener, jobs, threads } = build({ context: context as ThreadPrContext | null, allowed });
    await listener.onThreadSpecPublished(event());
    expect(jobs.dispatch).not.toHaveBeenCalled();
    expect(threads.recordPrReview).not.toHaveBeenCalled();
  });

  it('does not dispatch without a recorded PR requester', async () => {
    const { listener, jobs, access } = build({ context: { ...CONTEXT, requestedBy: null } });
    await listener.onThreadSpecPublished(event());
    expect(access.mayDispatchOnBehalf).not.toHaveBeenCalled();
    expect(jobs.dispatch).not.toHaveBeenCalled();
  });

  it('never throws: a refused dispatch and a failing context read both resolve', async () => {
    const refused = build({ dispatch: async () => { throw new Error('conflict'); } });
    await expect(refused.listener.onThreadSpecPublished(event())).resolves.toBeUndefined();
    expect(refused.threads.recordPrReview).not.toHaveBeenCalled();

    const broken = build();
    broken.threads.prContext.mockRejectedValue(new Error('db down'));
    await expect(broken.listener.onThreadSpecPublished(event())).resolves.toBeUndefined();
    expect(broken.jobs.dispatch).not.toHaveBeenCalled();
  });
});
