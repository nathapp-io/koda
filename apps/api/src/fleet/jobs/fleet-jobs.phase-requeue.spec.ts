import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetJobsService } from './fleet-jobs.service';
import type { FleetJobRecord } from './domain/fleet-job.domain';

/** Missions: only the mission engine starts another attempt of a phase, as a new job. */
describe('fleet jobs service requeue of a PHASE job', () => {
  const now = new Date('2026-10-01T00:00:00.000Z');
  const job = (over: Partial<FleetJobRecord>): FleetJobRecord => ({
    id: 'jp', projectId: 'p', repoId: 'r', ref: 'main', command: 'PHASE', feature: 'mission-demo', planFrom: null, profiles: [],
    maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
    runnerId: null, runnerBootId: null, leaseEpoch: 1, state: 'FAILED', stateReason: null, requestedById: 'u',
    queuedAt: now, assignedAt: null, startedAt: null, finishedAt: now, cancelRequestedAt: null,
    naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null,
    costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: null, cancelReason: null, scheduleId: null,
    coalescedCount: 0, scheduleCountedAt: null, lastHeartbeatAt: null, finishResult: null, escalationReason: null,
    exitCode: null, resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null,
    stories: null, storiesTruncated: false, postRun: null, workflow: null, configResult: null, eventSeq: 0, ackedRunnerSeq: 0, attributedAt: null, updatedAt: now,
    ...over,
  }) as FleetJobRecord;

  const build = (current: FleetJobRecord) => {
    const repo = { lockById: vi.fn().mockResolvedValue(current), withdrawPendingCommands: vi.fn(), detachFromStoppedFlow: vi.fn() };
    const transitions = { apply: vi.fn() };
    const placement = { placeJob: vi.fn() };
    const service = new FleetJobsService(
      repo as never, placement as never, {} as never, { publish: vi.fn() } as never, transitions as never, {} as never,
      { assertNotPaused: vi.fn() } as never, { run: vi.fn((fn: () => Promise<unknown>) => fn()) } as never, {} as never, {} as never, {} as never, {} as never,
      mockAuditRecorder, {} as never, {} as never,
    );
    return { service, repo, transitions, placement };
  };

  it.each(['FAILED', 'CRASHED', 'CANCELLED'] as const)('refuses a %s PHASE job with fleet.phaseRequeue and changes nothing', async (state) => {
    const { service, repo, transitions, placement } = build(job({ state }));
    const error = await service.requeue('u', 'p', 'jp').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictAppException);
    expect((error as ConflictAppException).prefix).toBe('fleet.phaseRequeue');
    expect(repo.withdrawPendingCommands).not.toHaveBeenCalled();
    expect(transitions.apply).not.toHaveBeenCalled();
    expect(placement.placeJob).not.toHaveBeenCalled();
  });

  it('refuses it for a caller that holds the transaction, such as the flow retry', async () => {
    const { service, transitions } = build(job({ state: 'FAILED' }));
    await expect(service.requeueLocked('u', 'p', 'jp', {}, now)).rejects.toMatchObject({ prefix: 'fleet.phaseRequeue' });
    expect(transitions.apply).not.toHaveBeenCalled();
  });

  it.each(['en', 'zh'])('has the message in %s', (lang) => {
    const messages = require(`../../i18n/${lang}/fleet.json`) as { phaseRequeue?: Record<string, string> };
    expect(messages.phaseRequeue?.['409']).toEqual(expect.any(String));
  });
});
