import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';
import type { Mock } from 'vitest';
import { FleetJobsService } from './fleet-jobs.service';
import type { FleetJobRecord } from './domain/fleet-job.domain';

const now = new Date('2026-11-19T12:00:00.000Z');

const flowJob = (overrides: Record<string, unknown> = {}) => ({
  id: 'j1', projectId: 'p1', repoId: 'repo1', ref: 'main', command: 'RUN', feature: 'f', planFrom: null, profiles: [],
  maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
  runnerId: 'rn1', runnerBootId: 'boot1', leaseEpoch: 3, state: 'RUNNING', stateReason: null, requestedById: 'u2',
  requestedByType: 'USER', queuedAt: now, assignedAt: now, startedAt: now, finishedAt: null, cancelRequestedAt: null,
  cancelReason: null, naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null,
  currentPhase: null, costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: now, scheduleId: null, coalescedCount: 0,
  scheduleCountedAt: null, lastHeartbeatAt: null, finishResult: null, escalationReason: null, exitCode: null,
  resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null, stories: null, storiesTruncated: false,
  postRun: null, configResult: null, flowId: 'flow1', flowStep: 'RUN', flowFeatureId: null, threadId: null,
  eventSeq: 0, ackedRunnerSeq: 0, attributedAt: null, updatedAt: now,
  ...overrides,
}) as FleetJobRecord;

const ACTOR = { type: 'USER', id: 'u1' } as const;

/** Candidates come from the unlocked query; `locked` overrides the row re-read under the job lock. */
const setup = (candidates: FleetJobRecord[], locked?: FleetJobRecord[]) => {
  const rows = locked ?? candidates;
  const repo = {
    findFlowLiveJobs: vi.fn().mockResolvedValue(candidates),
    lockById: vi.fn(async (id: string) => rows.find((job) => job.id === id) ?? null),
    findPendingCommand: vi.fn().mockResolvedValue(null),
    update: vi.fn(async (id: string, patch: Record<string, unknown>) => ({ ...(rows.find((job) => job.id === id) ?? {}), ...patch })),
    createCommand: vi.fn(),
    appendEvent: vi.fn(),
  };
  const activity: { record: Mock } = { record: vi.fn() };
  const live = { event: vi.fn((job: FleetJobRecord) => ({ id: job.id })), publish: vi.fn() };
  const transitions = { apply: vi.fn().mockResolvedValue({ job: flowJob({ state: 'CANCELLED' }), live: { id: 'transition' } }) };
  const notifier = { notify: vi.fn() };
  const service = new FleetJobsService(
    repo as never, {} as never, activity as never, live as never, transitions as never, notifier as never,
    {} as never, { run: vi.fn((fn: () => Promise<unknown>) => fn()) } as never, {} as never, {} as never,
    {} as never, {} as never, mockAuditRecorder, {} as never, {} as never,
  );
  return { service, repo, activity, live, transitions, notifier };
};

const EMPTY = { cancelled: [], requested: [], live: [], wake: [] };

describe('cancel live step jobs of a stopped flow (US-003)', () => {
  it('AC-1: transitions a QUEUED job to CANCELLED on the server with reason flow stopped', async () => {
    const job = flowJob({ id: 'j1', state: 'QUEUED', runnerId: null, leaseEpoch: 0 });
    const { service, transitions } = setup([job]);
    await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(transitions.apply).toHaveBeenCalledTimes(1);
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({ to: 'CANCELLED', by: 'server', reason: 'flow stopped' }));
  });

  it('AC-2: returns the QUEUED job id in cancelled', async () => {
    const job = flowJob({ id: 'j1', state: 'QUEUED', runnerId: null });
    const { service } = setup([job]);
    await expect(service.cancelForFlowStop('flow1', ACTOR, now)).resolves.toEqual({
      cancelled: ['j1'], requested: [], live: [{ id: 'transition' }], wake: [],
    });
  });

  it('AC-3: cancels an ASSIGNED job whose ASSIGN for its leaseEpoch is still pending', async () => {
    const job = flowJob({ id: 'j1', state: 'ASSIGNED' });
    const { service, repo, transitions } = setup([job]);
    repo.findPendingCommand.mockResolvedValue({ id: 'assign' });
    await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(repo.findPendingCommand).toHaveBeenCalledWith({ jobId: 'j1', type: 'ASSIGN', leaseEpoch: 3 });
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({
      job, to: 'CANCELLED', by: 'server', now, reason: 'flow stopped',
      extra: { cancelReason: 'flow stopped', cancelRequestedById: 'u1', cancelRequestedByType: 'USER' },
    }));
  });

  it('AC-4: returns the unacked ASSIGNED job id in cancelled', async () => {
    const job = flowJob({ id: 'j1', state: 'ASSIGNED' });
    const { service, repo } = setup([job]);
    repo.findPendingCommand.mockResolvedValue({ id: 'assign' });
    const result = await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(result.cancelled).toEqual(['j1']);
    expect(result.requested).toEqual([]);
  });

  it('AC-5: requests cancellation on a RUNNING job with the actor and the flow-stopped reason', async () => {
    const job = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1', leaseEpoch: 3 });
    const { service, repo } = setup([job]);
    await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(repo.update).toHaveBeenCalledWith('j2', {
      cancelRequestedAt: now, cancelReason: 'flow stopped', cancelRequestedById: 'u1', cancelRequestedByType: 'USER',
    });
  });

  it('AC-6: creates one current-epoch CANCEL command for the running job', async () => {
    const job = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1', leaseEpoch: 3 });
    const { service, repo } = setup([job]);
    await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(repo.createCommand).toHaveBeenCalledTimes(1);
    expect(repo.createCommand).toHaveBeenCalledWith({ runnerId: 'rn1', jobId: 'j2', type: 'CANCEL', leaseEpoch: 3, payload: {} });
  });

  it('AC-7: returns the running job in requested and its runner in wake', async () => {
    const job = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1', leaseEpoch: 3 });
    const { service } = setup([job]);
    const result = await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(result).toMatchObject({ requested: ['j2'], wake: ['rn1'] });
  });

  it('AC-10: records one job.cancel_requested activity row attributed to the actor', async () => {
    const job = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1', leaseEpoch: 3, requestedById: 'u9' });
    const { service, activity } = setup([job]);
    await service.cancelForFlowStop('flow1', { type: 'AGENT', id: 'ag1' }, now);
    expect(activity.record).toHaveBeenCalledTimes(1);
    expect(activity.record).toHaveBeenCalledWith({
      actorType: 'AGENT', actorId: 'ag1', action: 'job.cancel_requested', entityType: 'job',
      entityId: 'j2', jobId: 'j2', projectId: 'p1', responsibleUserId: 'u9',
      payload: { state: 'RUNNING', reason: 'flow stopped' },
    });
  });

  it('AC-10: a RUNNING job of an agent-requested job records no responsible user', async () => {
    const job = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1', requestedById: 'ag9', requestedByType: 'AGENT' });
    const { service, activity } = setup([job]);
    await service.cancelForFlowStop('flow1', { type: 'AGENT', id: 'ag1' }, now);
    expect(activity.record).toHaveBeenCalledWith(expect.objectContaining({ responsibleUserId: null }));
  });

  it('AC-11/12: skips a RUNNING job that already has a pending cancellation request', async () => {
    const job = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1', cancelRequestedAt: now });
    const { service, repo } = setup([job]);
    const result = await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.createCommand).not.toHaveBeenCalled();
    expect(result).toEqual(EMPTY);
  });

  it('AC-13/14/15: writes nothing for a job that is UPLOADING when locked', async () => {
    const candidate = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1' });
    const uploading = flowJob({ id: 'j2', state: 'UPLOADING', runnerId: 'rn1' });
    const { service, repo, transitions } = setup([candidate], [uploading]);
    await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(transitions.apply).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.createCommand).not.toHaveBeenCalled();
  });

  it('AC-16: an UPLOADING step job contributes neither its id nor its runner to the result', async () => {
    const candidate = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1' });
    const uploading = flowJob({ id: 'j2', state: 'UPLOADING', runnerId: 'rn1' });
    const { service } = setup([candidate], [uploading]);
    await expect(service.cancelForFlowStop('flow1', ACTOR, now)).resolves.toEqual(EMPTY);
  });

  it('AC-17: locks the candidate jobs in job-id order whatever order the query returned', async () => {
    const j3 = flowJob({ id: 'j3', state: 'QUEUED', runnerId: null });
    const j1 = flowJob({ id: 'j1', state: 'QUEUED', runnerId: null });
    const { service, repo } = setup([j3, j1]);
    await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(repo.lockById.mock.calls.map(([id]) => id)).toEqual(['j1', 'j3']);
  });

  it('leaves a job another flow owns untouched after the lock', async () => {
    const candidate = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1' });
    const other = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1', flowId: 'flow2' });
    const { service, repo, transitions } = setup([candidate], [other]);
    await expect(service.cancelForFlowStop('flow1', ACTOR, now)).resolves.toEqual(EMPTY);
    expect(transitions.apply).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('leaves an acked ASSIGNED job to its runner with a cancel request', async () => {
    const job = flowJob({ id: 'j2', state: 'ASSIGNED', runnerId: 'rn1', leaseEpoch: 4 });
    const { service, repo, transitions } = setup([job]);
    const result = await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(transitions.apply).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalledWith('j2', expect.objectContaining({ cancelRequestedAt: now }));
    expect(repo.createCommand).toHaveBeenCalledWith({ runnerId: 'rn1', jobId: 'j2', type: 'CANCEL', leaseEpoch: 4, payload: {} });
    expect(result.requested).toEqual(['j2']);
  });

  it('writes a lifecycle event naming the flow-stopped reason', async () => {
    const job = flowJob({ id: 'j2', state: 'RUNNING', runnerId: 'rn1', leaseEpoch: 3 });
    const { service, repo } = setup([job]);
    await service.cancelForFlowStop('flow1', ACTOR, now);
    expect(repo.appendEvent).toHaveBeenCalledWith('j2', {
      leaseEpoch: 3, runnerSeq: null, type: 'lifecycle',
      payload: { level: 'info', message: 'cancel requested (flow stopped)' },
    });
  });
});

describe('publishCancellation (US-003)', () => {
  it('AC-8/9: an empty result publishes nothing and wakes no runner', () => {
    const { service, live, notifier } = setup([]);
    service.publishCancellation(EMPTY);
    expect(live.publish).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('AC-23: publishes the live events once', () => {
    const { service, live } = setup([]);
    service.publishCancellation({ cancelled: [], requested: ['j2', 'j4'], live: [{ id: 'e1' }, { id: 'e2' }] as never, wake: ['rn1', 'rn1'] });
    expect(live.publish).toHaveBeenCalledTimes(1);
    expect(live.publish).toHaveBeenCalledWith([{ id: 'e1' }, { id: 'e2' }]);
  });

  it('AC-24: wakes each distinct runner once', () => {
    const { service, notifier } = setup([]);
    service.publishCancellation({ cancelled: [], requested: ['j2', 'j4'], live: [{ id: 'e1' }, { id: 'e2' }] as never, wake: ['rn1', 'rn1'] });
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    expect(notifier.notify).toHaveBeenCalledWith('rn1');
  });

  it('wakes every distinct runner of a multi-runner result', () => {
    const { service, notifier } = setup([]);
    service.publishCancellation({ cancelled: [], requested: ['j2', 'j3'], live: [], wake: ['rn2', 'rn1', 'rn2'] });
    expect(notifier.notify.mock.calls.map(([id]) => id)).toEqual(['rn2', 'rn1']);
  });
});

/**
 * #721: a stop that read the flow's live jobs before a step job's insert committed never saw it. The advance pass
 * that dispatched the job finds the flow stopped in its record transaction and ends that one job through the same
 * rules. Nobody asked for this cancel by hand, so the actor is the system and no requester is stored.
 */
describe('cancel the step job a stopped flow dispatched (#721)', () => {
  it('ends a QUEUED job on the server as the system with reason flow stopped', async () => {
    const job = flowJob({ id: 'j1', state: 'QUEUED', runnerId: null, leaseEpoch: 0 });
    const { service, repo, transitions } = setup([], [job]);
    const result = await service.cancelDispatchedForFlowStop('flow1', 'j1', now);
    expect(repo.findFlowLiveJobs).not.toHaveBeenCalled();
    expect(repo.lockById).toHaveBeenCalledExactlyOnceWith('j1');
    expect(transitions.apply).toHaveBeenCalledExactlyOnceWith({
      job, to: 'CANCELLED', by: 'server', now, actor: { type: 'SYSTEM', id: 'system' }, reason: 'flow stopped',
      extra: { cancelReason: 'flow stopped' },
    });
    expect(result).toEqual({ cancelled: ['j1'], requested: [], live: [{ id: 'transition' }], wake: [] });
  });

  it('requests cancellation of a job a runner already started, attributed to the system', async () => {
    const job = flowJob({ id: 'j1', state: 'RUNNING', runnerId: 'rn1', leaseEpoch: 3, requestedById: 'u9' });
    const { service, repo, activity } = setup([], [job]);
    const result = await service.cancelDispatchedForFlowStop('flow1', 'j1', now);
    expect(repo.update).toHaveBeenCalledWith('j1', { cancelRequestedAt: now, cancelReason: 'flow stopped' });
    expect(repo.createCommand).toHaveBeenCalledExactlyOnceWith({ runnerId: 'rn1', jobId: 'j1', type: 'CANCEL', leaseEpoch: 3, payload: {} });
    expect(activity.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actorType: 'SYSTEM', actorId: 'system', action: 'job.cancel_requested', entityId: 'j1', responsibleUserId: 'u9',
    }));
    expect(result).toMatchObject({ cancelled: [], requested: ['j1'], wake: ['rn1'] });
  });

  it('leaves a job that belongs to another flow', async () => {
    const job = flowJob({ id: 'j1', state: 'QUEUED', runnerId: null, flowId: 'flow2' });
    const { service, transitions } = setup([], [job]);
    await expect(service.cancelDispatchedForFlowStop('flow1', 'j1', now)).resolves.toEqual(EMPTY);
    expect(transitions.apply).not.toHaveBeenCalled();
  });

  it('leaves a job that already finished', async () => {
    const job = flowJob({ id: 'j1', state: 'COMPLETED' });
    const { service, transitions, repo } = setup([], [job]);
    await expect(service.cancelDispatchedForFlowStop('flow1', 'j1', now)).resolves.toEqual(EMPTY);
    expect(transitions.apply).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });
});
