import { FleetJobOutcomeRecorder } from './job-outcome.recorder';
import type { FleetJobRecord } from './domain/fleet-job.domain';
import { FLEET_THREAD_OUTCOME, jobThreadNote, parseThreadOutcomePayload } from '../common/thread-outcome-events';
import type { OutboxService } from '@nathapp/nestjs-outbox';

const job = (over: Partial<FleetJobRecord> = {}): FleetJobRecord => ({
  id: 'j1', projectId: 'p1', repoId: 'r1', feature: 'add', leaseEpoch: 2, state: 'FAILED', requestedById: 'u1', resultPrUrl: null,
  command: 'RUN', stateReason: null, costSpentUsd: '0.0000',
  ...over,
} as FleetJobRecord);

describe('FleetJobOutcomeRecorder (S4a §2.4, D513)', () => {
  const repo = { findRepo: vi.fn(async () => ({ owner: 'acme', name: 'app' })) };
  const outbox = { record: vi.fn(async (..._args: Parameters<OutboxService['record']>) => undefined) };
  const recorder = new FleetJobOutcomeRecorder(repo as never, outbox as never);
  afterEach(() => vi.clearAllMocks());

  it.each([
    ['ESCALATED', null, 'escalated'],
    ['FAILED', null, 'failed'],
    ['CRASHED', null, 'crashed'],
    ['COMPLETED', 'https://github.com/acme/app/pull/4', 'pr_opened'],
  ] as const)('enqueues %s as %s', async (state, pr, outcome) => {
    await recorder.onTerminal(job({ state, resultPrUrl: pr }));
    expect(outbox.record).toHaveBeenCalledWith({
      type: 'fleet_job_outcome',
      payload: { jobId: 'j1', leaseEpoch: 2, projectId: 'p1', requestedById: 'u1', outcome, repo: 'acme/app', feature: 'add', resultPrUrl: pr },
      metadata: { projectId: 'p1', eventId: 'j1:2' },
    });
  });

  describe('thread outcomes', () => {
    const threadEvent = () => outbox.record.mock.calls.find(([event]) => event.type === FLEET_THREAD_OUTCOME)?.[0];

    it('records a parsed outcome and exact note for an agent-requested origin job', async () => {
      const failed = job({
        originThreadId: 't1', flowId: null, requestedByType: 'AGENT', requestedById: 'a1',
        command: 'RUN', state: 'FAILED', stateReason: 'checkout failed', costSpentUsd: '1.2500',
      });
      await recorder.onTerminal(failed);
      const event = threadEvent();
      expect(event).toBeDefined();
      expect(event?.metadata).toEqual({ projectId: 'p1', eventId: 'j1:2:thread' });
      const payload = parseThreadOutcomePayload(event?.payload);
      expect(payload).toEqual({
        eventId: 'j1:2:thread', threadId: 't1', projectId: 'p1', wake: true,
        requester: { type: 'AGENT', id: 'a1' },
        note: jobThreadNote(failed, { owner: 'acme', name: 'app' }),
      });
    });

    it('US-002 AC-9: suppresses wake when requester and canceller id/type match', async () => {
      await recorder.onTerminal(job({ originThreadId: 't1', flowId: null, state: 'CANCELLED', requestedById: 'u1', requestedByType: 'USER', cancelRequestedById: 'u1', cancelRequestedByType: 'USER' }));
      expect(parseThreadOutcomePayload(threadEvent()?.payload)?.wake).toBe(false);
    });

    it.each([
      ['US-002 AC-10', { cancelRequestedById: 'u2', cancelRequestedByType: 'USER' }],
      ['US-002 AC-11', { cancelRequestedById: 'u1', cancelRequestedByType: 'AGENT' }],
      ['US-002 AC-12', { cancelRequestedById: null, cancelRequestedByType: null }],
    ])('%s: keeps wake enabled when canceller differs or is absent', async (_ac, canceller) => {
      await recorder.onTerminal(job({ originThreadId: 't1', flowId: null, state: 'CANCELLED', requestedById: 'u1', requestedByType: 'USER', ...canceller }));
      expect(parseThreadOutcomePayload(threadEvent()?.payload)?.wake).toBe(true);
    });

    it.each(['CRASHED', 'CANCELLED'] as const)('wakes for %s', async (state) => {
      await recorder.onTerminal(job({ originThreadId: 't1', flowId: null, state }));
      expect(parseThreadOutcomePayload(threadEvent()?.payload)?.wake).toBe(true);
    });

    it('US-004 AC-10: suppresses wake for a job the operator stopped', async () => {
      await recorder.onTerminal(job({
        originThreadId: 't1', flowId: null, state: 'CANCELLED', requestedById: 'u1', requestedByType: 'USER',
        cancelReason: 'stopped by operator',
      }));
      expect(parseThreadOutcomePayload(threadEvent()?.payload)?.wake).toBe(false);
    });

    it('US-004 AC-11: keeps wake for a job cancelled by a budget policy', async () => {
      await recorder.onTerminal(job({
        originThreadId: 't1', flowId: null, state: 'CANCELLED', requestedById: 'u1', requestedByType: 'USER',
        cancelReason: 'budget:p1',
      }));
      expect(parseThreadOutcomePayload(threadEvent()?.payload)?.wake).toBe(true);
    });

    it.each([['ESCALATED', true], ['COMPLETED', false]] as const)('uses wake=%s for %s', async (state, wake) => {
      await recorder.onTerminal(job({ originThreadId: 't1', flowId: null, state }));
      expect(parseThreadOutcomePayload(threadEvent()?.payload)?.wake).toBe(wake);
    });

    it('ignores missing and null origin threads', async () => {
      await recorder.onTerminal(job());
      await recorder.onTerminal(job({ originThreadId: null }));
      expect(outbox.record).not.toHaveBeenCalledWith(expect.objectContaining({ type: FLEET_THREAD_OUTCOME }));
    });

    it('ignores flow jobs and THREAD jobs', async () => {
      await recorder.onTerminal(job({ originThreadId: 't1', flowId: 'flow1' }));
      await recorder.onTerminal(job({ originThreadId: 't1', flowId: null, command: 'THREAD' }));
      expect(outbox.record).not.toHaveBeenCalledWith(expect.objectContaining({ type: FLEET_THREAD_OUTCOME }));
    });

    it('keeps the existing user notification alongside a thread outcome', async () => {
      await recorder.onTerminal(job({ originThreadId: 't1', flowId: null, requestedByType: 'USER' }));
      expect(outbox.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'fleet_job_outcome' }));
      expect(outbox.record).toHaveBeenCalledWith(expect.objectContaining({ type: FLEET_THREAD_OUTCOME }));
    });
  });

  const pushedFix = (over: Partial<FleetJobRecord> = {}): FleetJobRecord => job({
    command: 'FIX', state: 'COMPLETED', fixOutcome: 'pushed', resultSha: 'a'.repeat(40), feature: 'review-pr-22',
    requestedByType: 'USER', profiles: ['balanced'], maxCostUsd: '2.5000', ...over,
  });

  it('records a follow-up event snapshot for a completed pushed FIX', async () => {
    await recorder.onTerminal(pushedFix());
    expect(outbox.record).toHaveBeenCalledWith({
      type: 'fleet_fix_follow_up',
      payload: {
        jobId: 'j1', leaseEpoch: 2, projectId: 'p1', repoId: 'r1', prNumber: 22, headSha: 'a'.repeat(40),
        requestedById: 'u1', requestedByType: 'USER', profiles: ['balanced'], maxCostUsd: '2.5000',
      },
      metadata: { projectId: 'p1', eventId: 'j1:2:fix-follow-up' },
    });
  });

  it('records agent-requested FIX follow-ups without a notification', async () => {
    await recorder.onTerminal(pushedFix({ requestedByType: 'AGENT' }));
    expect(outbox.record).toHaveBeenCalledTimes(1);
    expect(outbox.record).toHaveBeenCalledWith(expect.objectContaining({
      type: 'fleet_fix_follow_up', payload: expect.objectContaining({ requestedByType: 'AGENT' }),
    }));
  });

  it('defaults a missing requester type to USER', async () => {
    const { requestedByType: _requestedByType, ...withoutType } = pushedFix();
    await recorder.onTerminal(withoutType as FleetJobRecord);
    expect(outbox.record).toHaveBeenCalledWith(expect.objectContaining({
      type: 'fleet_fix_follow_up', payload: expect.objectContaining({ requestedByType: 'USER' }),
    }));
  });

  it.each([
    ['nothing FIX', { command: 'FIX', state: 'COMPLETED', fixOutcome: 'nothing', resultSha: 'a'.repeat(40), feature: 'review-pr-22' }],
    ['failed FIX', { command: 'FIX', state: 'FAILED', fixOutcome: 'pushed', resultSha: 'a'.repeat(40), feature: 'review-pr-22' }],
    ['completed REVIEW', { command: 'REVIEW', state: 'COMPLETED', fixOutcome: 'pushed', resultSha: 'a'.repeat(40), feature: 'review-pr-22' }],
    ['FIX without sha', { command: 'FIX', state: 'COMPLETED', fixOutcome: 'pushed', resultSha: null, feature: 'review-pr-22' }],
    ['FIX with malformed feature', { command: 'FIX', state: 'COMPLETED', fixOutcome: 'pushed', resultSha: 'a'.repeat(40), feature: 'review-pr-x' }],
  ] as const)('does not record follow-up for %s', async (_label, over) => {
    await recorder.onTerminal(job({ ...over, resultPrUrl: null } as Partial<FleetJobRecord>));
    expect(outbox.record).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'fleet_fix_follow_up' }));
  });

  it.each(['CANCELLED', 'COMPLETED', 'RUNNING'] as const)('enqueues nothing for %s without a PR', async (state) => {
    await recorder.onTerminal(job({ state }));
    expect(outbox.record).not.toHaveBeenCalled();
    expect(repo.findRepo).not.toHaveBeenCalled();
  });

  it('falls back to the repo id when the repo row is gone', async () => {
    repo.findRepo.mockResolvedValueOnce(null);
    await recorder.onTerminal(job());
    expect(outbox.record).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ repo: 'r1' }) }));
  });

  it('ingest: a late escalation wins over a late PR url', async () => {
    await recorder.onIngestCorrection(job({ state: 'ESCALATED', resultPrUrl: 'https://x/pull/1' }), { escalated: true, prFilled: true });
    expect(outbox.record).toHaveBeenCalledTimes(1);
    expect(outbox.record).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ outcome: 'escalated' }) }));
  });

  it('ingest: a late PR url on a COMPLETED job is pr_opened; nothing else enqueues', async () => {
    await recorder.onIngestCorrection(job({ state: 'COMPLETED', resultPrUrl: 'https://x/pull/1' }), { escalated: false, prFilled: true });
    expect(outbox.record).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ outcome: 'pr_opened' }) }));
    outbox.record.mockClear();
    await recorder.onIngestCorrection(job({ state: 'COMPLETED', resultPrUrl: null }), { escalated: false, prFilled: false });
    expect(outbox.record).not.toHaveBeenCalled();
  });
});
