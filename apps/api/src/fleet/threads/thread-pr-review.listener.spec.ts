import { createMock } from '@golevelup/ts-vitest';
import { Logger } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { Reflector } from '@nestjs/core';
import { actorTypeFor, currentContext } from '../../action-context/action-context';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import { FleetDispatchException } from '../jobs/fleet-dispatch.exception';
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
    threadId: 't1', repoId: 'r1', sha: 'a'.repeat(40), paths: ['docs/spec.md'], previousSha: null,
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

  it('B2: an AGENT publisher reaches the dispatch as onBehalfOf, keeping the system writer as the actor', async () => {
    const seen: Array<{ actor?: unknown; behalf?: unknown; requesterType: string }> = [];
    const { listener, jobs } = build({
      context: { ...CONTEXT, requestedBy: { id: 'agent-1', type: 'AGENT' } },
      dispatch: async () => {
        seen.push({ actor: currentContext()?.actor, behalf: currentContext()?.onBehalfOf, requesterType: actorTypeFor('agent-1') });
        return { job: { id: 'J1' } } as unknown as DispatchResultDto;
      },
    });
    await listener.onThreadSpecPublished(event());
    expect(jobs.dispatch).toHaveBeenCalledExactlyOnceWith(
      'agent-1', 'p1',
      { command: 'REVIEW', repoId: 'r1', prNumber: 7, profiles: ['fast'], maxCostUsd: 2.5 },
      { auditKey: 'system.thread-pr-review.dispatch' },
    );
    // The writer keeps the authority; the publisher's own type is what `actorTypeFor` answers, so the stored job's
    // requester is an AGENT rather than the USER a behalf-less system context falls back to.
    expect(seen).toEqual([{ actor: { type: 'SYSTEM', id: 'thread-pr-review' }, behalf: { type: 'AGENT', id: 'agent-1' }, requesterType: 'AGENT' }]);
    expect(currentContext()).toBeUndefined();
  });

  it('declares the dispatch system writer key on the class', () => {
    expect(new Reflector().get(SYSTEM_WRITER_METADATA, ThreadPrReviewListener)).toBe('system.thread-pr-review.dispatch');
  });

  it('records the created job id from DispatchResultDto.job.id on the thread', async () => {
    const { listener, threads } = build();
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { jobId: 'J1' }, 'r1');
  });

  it('dispatches only after the publisher is rechecked against the thread project', async () => {
    const { listener, threads, access, jobs } = build();
    await listener.onThreadSpecPublished(event());
    expect(threads.prContext).toHaveBeenCalledExactlyOnceWith('t1', 'r1');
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
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', {
      error: context && (context as ThreadPrContext).repoId === null ? 'dispatch_refused' : 'not_allowed',
    }, 'r1');
  });

  it('does not dispatch without a recorded PR requester', async () => {
    const { listener, jobs, access, threads } = build({ context: { ...CONTEXT, requestedBy: null } });
    await listener.onThreadSpecPublished(event());
    expect(access.mayDispatchOnBehalf).not.toHaveBeenCalled();
    expect(jobs.dispatch).not.toHaveBeenCalled();
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'not_allowed' }, 'r1');
  });

  it('never throws and records a stable failure when dispatch or context lookup fails', async () => {
    const refused = build({ dispatch: async () => { throw new Error('conflict'); } });
    await expect(refused.listener.onThreadSpecPublished(event())).resolves.toBeUndefined();
    expect(refused.threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'dispatch_failed' }, 'r1');

    const broken = build();
    broken.threads.prContext.mockRejectedValue(new Error('db down'));
    await expect(broken.listener.onThreadSpecPublished(event())).resolves.toBeUndefined();
    expect(broken.jobs.dispatch).not.toHaveBeenCalled();
    expect(broken.threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'dispatch_failed' }, 'r1');
  });

  it('AC-1: records not_allowed when the publisher cannot dispatch on its behalf', async () => {
    const { listener, threads } = build({ allowed: false });
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'not_allowed' }, 'r1');
  });

  it('AC-2: does not dispatch when the publisher cannot dispatch on its behalf', async () => {
    const { listener, jobs } = build({ allowed: false });
    await listener.onThreadSpecPublished(event());
    expect(jobs.dispatch).not.toHaveBeenCalled();
  });

  it('AC-3: records not_allowed when the PR context has no requester', async () => {
    const { listener, threads } = build({ context: { ...CONTEXT, requestedBy: null } });
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'not_allowed' }, 'r1');
  });

  it('AC-4: records dispatch_refused and does not dispatch when the repo is gone', async () => {
    const { listener, threads, jobs } = build({ context: { ...CONTEXT, repoId: null } });
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'dispatch_refused' }, 'r1');
    expect(jobs.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['AC-5', 'budget pause', new BudgetPausedException({ id: 'b1', scopeType: 'PROJECT', scopeId: 'p1', scopeKey: 'project:p1' }), 'budget_paused'],
    ['AC-6', 'conflict', new ConflictAppException({}, 'test'), 'dispatch_refused'],
    ['AC-7', 'validation refusal', new ValidationAppException({}, 'test'), 'dispatch_refused'],
    ['AC-8', 'not found', new NotFoundAppException({}, 'test'), 'dispatch_refused'],
    ['AC-9', 'fleet dispatch refusal', new FleetDispatchException('runner_misfit'), 'dispatch_refused'],
  ])('%s: records %s as %s', async (_ac, _case, error, expected) => {
    const { listener, threads } = build({ dispatch: async () => { throw error; } });
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: expected }, 'r1');
  });

  it('AC-10: records dispatch_failed for an arbitrary error', async () => {
    const { listener, threads } = build({ dispatch: async () => { throw new Error('secret-text'); } });
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'dispatch_failed' }, 'r1');
  });

  it('AC-11: warns with the exception class and never logs secret error text', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warn.mockClear();
    try {
      const { listener } = build({ dispatch: async () => { throw new Error('secret-text'); } });
      await listener.onThreadSpecPublished(event());
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Error'));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-text');
    } finally {
      warn.mockRestore();
    }
  });

  it('AC-13: records not_allowed when stored publisher access is unknown', async () => {
    const { listener, threads } = build({ allowed: false });
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'not_allowed' }, 'r1');
  });

  it('AC-14: records not_allowed when stored publisher is disabled', async () => {
    const { listener, threads } = build({ allowed: false });
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'not_allowed' }, 'r1');
  });

  it('AC-15: successful dispatch records its job id and clears the review error', async () => {
    const { listener, threads } = build();
    await listener.onThreadSpecPublished(event());
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { jobId: 'J1' }, 'r1');
  });
});
