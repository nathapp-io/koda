import { NotFoundAppException } from '@nathapp/nestjs-common';
import { FleetJobsService } from './fleet-jobs.service';
import type { FleetJobRecord } from './domain/fleet-job.domain';
import type { AuditRecorder } from '../../audit/audit-recorder.service';

describe('FleetJobsService.undismiss (US-006)', () => {
  const now = new Date('2026-12-01T10:00:00.000Z');
  const dismissedAt = new Date('2026-12-01T09:00:00.000Z');

  const job = (over: Record<string, unknown> = {}) => ({
    id: 'j1', projectId: 'p1', repoId: 'r1', ref: 'main', command: 'RUN', feature: 'f', profiles: [],
    maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
    runnerId: null, runnerBootId: null, leaseEpoch: 1, state: 'FAILED', stateReason: null, requestedById: 'dev',
    queuedAt: now, assignedAt: null, startedAt: null, finishedAt: now, cancelRequestedAt: null, cancelReason: null,
    naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null,
    costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: null, scheduleId: null, coalescedCount: 0,
    scheduleCountedAt: null, lastHeartbeatAt: null, finishResult: null, escalationReason: null, exitCode: null,
    resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null, stories: null, storiesTruncated: false,
    postRun: null, workflow: null, configResult: null, eventSeq: 0, ackedRunnerSeq: 0, attributedAt: null,
    updatedAt: now, attentionDismissedAt: dismissedAt, attentionDismissedById: 'first', attentionDismissedByType: 'USER',
    ...over,
  }) as unknown as FleetJobRecord;

  function setup(current: FleetJobRecord | null = job()) {
    let inside = false;
    const live = {
      event: vi.fn((record: FleetJobRecord) => ({ id: 'ev1', jobId: record.id, state: record.state })),
      publish: vi.fn(() => { expect(inside).toBe(false); }),
    };
    const repo = {
      lockById: vi.fn(async () => current),
      update: vi.fn(async (_id: string, patch: Record<string, unknown>) => ({ ...current, ...patch })),
    };
    const audit = { record: vi.fn(async (..._args: Parameters<AuditRecorder['record']>) => { expect(inside).toBe(true); }) };
    const approvals = { countPendingByJob: vi.fn().mockResolvedValue(new Map()) };
    const tickets = { forJob: vi.fn().mockResolvedValue([]) };
    const tx = {
      run: vi.fn(async (fn: () => Promise<unknown>) => { inside = true; try { return await fn(); } finally { inside = false; } }),
    };
    const service = new FleetJobsService(
      repo as never, {} as never, {} as never, live as never, {} as never, {} as never, {} as never,
      tx as never, approvals as never, tickets as never, {} as never, {} as never, audit as never, {} as never, {} as never,
    );
    return { service, repo, live, audit };
  }

  it.each(['FAILED', 'ESCALATED', 'CRASHED'])('AC-9: undismiss of a %s job publishes one live job event after its transaction', async (state) => {
    const { service, live, audit, repo } = setup(job({ state }));
    const dto = await service.undismiss('u1', 'p1', 'j1');

    expect(repo.update).toHaveBeenCalledExactlyOnceWith('j1', {
      attentionDismissedAt: null, attentionDismissedById: null, attentionDismissedByType: null,
    });
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.job.dismiss', resourceType: 'fleet-job', resourceId: 'j1', projectId: 'p1', summary: `undismissed from ${state}`,
    });
    expect(audit.record.mock.calls[0]?.[0].summary).not.toBe(`dismissed from ${state}`);
    expect(live.publish).toHaveBeenCalledExactlyOnceWith([{ id: 'ev1', jobId: 'j1', state }]);
    expect(dto).toMatchObject({ id: 'j1', state, attentionDismissedAt: null, tickets: [], pendingApprovals: 0 });
  });

  it('AC-4/AC-5: undismiss of a job that is not dismissed answers unchanged and writes nothing', async () => {
    const { service, live, audit, repo } = setup(job({ attentionDismissedAt: null, attentionDismissedById: null, attentionDismissedByType: null }));

    const dto = await service.undismiss('u1', 'p1', 'j1');

    expect(dto).toMatchObject({ id: 'j1', state: 'FAILED', attentionDismissedAt: null });
    expect(repo.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(live.event).not.toHaveBeenCalled();
    expect(live.publish).not.toHaveBeenCalled();
  });

  it.each(['QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING', 'COMPLETED', 'CANCELLED'])(
    'AC-6: refuses a %s job with 409 fleet.jobState and writes nothing',
    async (state) => {
      const { service, repo, audit, live } = setup(job({ state }));
      await expect(service.undismiss('u1', 'p1', 'j1')).rejects.toMatchObject({
        prefix: 'fleet.jobState', code: 409, args: { state },
      });
      expect(repo.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(live.publish).not.toHaveBeenCalled();
    },
  );

  it('answers 404 for a job of another project or a job that does not exist', async () => {
    const otherProject = setup(job({ projectId: 'p2' }));
    await expect(otherProject.service.undismiss('u1', 'p1', 'j1')).rejects.toBeInstanceOf(NotFoundAppException);
    expect(otherProject.repo.update).not.toHaveBeenCalled();

    const missing = setup(null);
    await expect(missing.service.undismiss('u1', 'p1', 'j1')).rejects.toBeInstanceOf(NotFoundAppException);
    expect(missing.repo.update).not.toHaveBeenCalled();
  });
});
