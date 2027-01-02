import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetJobsService } from './fleet-jobs.service';
import type { FleetJobRecord } from './domain/fleet-job.domain';

/** S5a: a THREAD job is never requeued; a new session goes through the send route. */
describe('fleet jobs service requeue refuses a THREAD job (S5a)', () => {
  const now = new Date('2026-10-01T00:00:00.000Z');
  const job = (over: Partial<FleetJobRecord>): FleetJobRecord => ({
    id: 'jt', projectId: 'p', repoId: 'r', ref: 'main', command: 'THREAD', feature: 'thread-1', planFrom: null, profiles: [],
    maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
    runnerId: null, runnerBootId: null, leaseEpoch: 1, state: 'CRASHED', stateReason: null, requestedById: 'u',
    queuedAt: now, assignedAt: null, startedAt: null, finishedAt: null, cancelRequestedAt: null,
    naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null,
    costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: null, cancelReason: null, scheduleId: null,
    coalescedCount: 0, scheduleCountedAt: null, lastHeartbeatAt: null, finishResult: null, escalationReason: null,
    exitCode: null, resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null,
    stories: null, storiesTruncated: false, postRun: null, workflow: null, configResult: null, eventSeq: 0, ackedRunnerSeq: 0, attributedAt: null, updatedAt: now,
    ...over,
  }) as FleetJobRecord;

  const build = (current: FleetJobRecord) => {
    const repo = { lockById: vi.fn().mockResolvedValue(current), withdrawPendingCommands: vi.fn(), detachFromStoppedFlow: vi.fn(), findById: vi.fn().mockResolvedValue(current) };
    const transitions = { apply: vi.fn() };
    const budgets = { assertNotPaused: vi.fn() };
    const placement = { placeJob: vi.fn() };
    const txManager = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    const service = new FleetJobsService(
      repo as never, placement as never, {} as never, { publish: vi.fn() } as never, transitions as never, {} as never,
      budgets as never, txManager as never, { countPendingByJob: vi.fn().mockResolvedValue(new Map()) } as never, { forJob: vi.fn().mockResolvedValue([]) } as never, { onRunRequeued: vi.fn() } as never, { findByJobId: vi.fn() } as never,
      mockAuditRecorder,
      { selectForReview: vi.fn().mockResolvedValue([]) } as never, { snapshotForFix: vi.fn().mockResolvedValue(undefined) } as never,
    );
    return { service, repo, transitions, budgets, placement };
  };

  it('AC-14 resets workflow while requeueing a failed RUN job', async () => {
    const workflow = { runId: 'run-1', outcome: 'draft' as const, workflowPassed: false, reasons: [], openItems: [] };
    const failed = job({ command: 'RUN', state: 'FAILED', workflow });
    const { service, repo, transitions, placement } = build(failed);
    vi.mocked(repo.findById).mockResolvedValue({ ...failed, state: 'QUEUED', workflow: null });
    vi.mocked(transitions.apply).mockImplementation(async (input: never) => {
      const args = input as unknown as { job: FleetJobRecord; extra: Partial<FleetJobRecord> };
      return { job: { ...args.job, ...args.extra, state: 'QUEUED' } as FleetJobRecord, live: {} as never };
    });
    vi.mocked(placement.placeJob).mockResolvedValue({ assigned: false, runnerId: null, misfits: [] } as never);
    const result = await service.requeue('u', 'p', 'jt');
    expect(result.job.state).toBe('QUEUED');
    // Before the transition: its result is what the caller and the placement go on with.
    expect(repo.detachFromStoppedFlow).toHaveBeenCalledWith('jt');
    expect(repo.detachFromStoppedFlow.mock.invocationCallOrder[0]).toBeLessThan(transitions.apply.mock.invocationCallOrder[0]);
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({ extra: expect.objectContaining({ workflow: null }) }));
  });

  it('answers 409 fleet.jobState for a CRASHED THREAD job and changes nothing', async () => {
    const { service, repo, transitions, budgets, placement } = build(job({ state: 'CRASHED' }));
    const error = await service.requeue('u', 'p', 'jt').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictAppException);
    expect((error as ConflictAppException).prefix).toBe('fleet.jobState');
    expect((error as ConflictAppException).args).toEqual({ state: 'CRASHED' });
    expect(repo.withdrawPendingCommands).not.toHaveBeenCalled();
    expect(transitions.apply).not.toHaveBeenCalled();
    expect(budgets.assertNotPaused).not.toHaveBeenCalled();
    expect(placement.placeJob).not.toHaveBeenCalled();
  });
});
