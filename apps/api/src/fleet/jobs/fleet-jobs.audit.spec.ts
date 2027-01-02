import { FleetJobsService } from './fleet-jobs.service';
import { runWithActor } from '../../action-context/action-context';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import type { FleetJobRecord } from './domain/fleet-job.domain';

describe('FleetJobsService transactional audit', () => {
  const job = { id: 'j', projectId: 'p', repoId: 'r', command: 'RUN', feature: 'secret', state: 'QUEUED', profiles: [], selectorLabels: [], queuedAt: new Date(), updatedAt: new Date(), costSpentUsd: '0', costCarriedUsd: '0' } as FleetJobRecord;

  function setup(current = job) {
    let inside = false;
    const order: string[] = [];
    const at: { lockInside: boolean | null } = { lockInside: null };
    const repo = {
      findRepo: vi.fn().mockResolvedValue({ id: 'r', projectId: 'p', defaultBranch: 'main' }),
      // US-008: the insertion transaction's live-project lock, which records whether it ran inside the transaction.
      lockLiveProject: vi.fn(async () => { at.lockInside = inside; return true; }),
      createJob: vi.fn(async () => { order.push('create'); return current; }),
      lockIdleThread: vi.fn().mockResolvedValue(true),
      lockById: vi.fn().mockResolvedValue(current), findById: vi.fn().mockResolvedValue(current),
      appendEvent: vi.fn(), findPendingCommand: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue(current), createCommand: vi.fn(), withdrawPendingCommands: vi.fn(), detachFromStoppedFlow: vi.fn(),
    };
    const record = vi.fn(async () => { expect(inside).toBe(true); order.push('audit'); });
    const transitions = { apply: vi.fn(async () => { order.push('transition'); return { job: current, live: {} }; }) };
    const args = [repo, { placeJob: vi.fn().mockResolvedValue({ assigned: false, misfits: [] }) },
      { record: vi.fn(async () => { order.push('activity'); }) }, { publish: vi.fn(), event: vi.fn() },
      transitions, { notify: vi.fn() }, { assertNotPaused: vi.fn() },
      { run: async (fn: () => Promise<unknown>) => { inside = true; try { return await fn(); } finally { inside = false; } } },
      { countPendingByJob: vi.fn().mockResolvedValue(new Map()) },
      { resolveForDispatch: vi.fn().mockResolvedValue([]), link: vi.fn(), forJob: vi.fn().mockResolvedValue([]) }, { onRunRequeued: vi.fn() }, {}, { record },
      { selectForReview: vi.fn().mockResolvedValue([]) }, { snapshotForFix: vi.fn().mockResolvedValue(undefined) }];
    // Include the new dependency before implementation, without hiding missing calls.
    const service = new FleetJobsService(...args as unknown as ConstructorParameters<typeof FleetJobsService>);
    return { service, record, repo, order, at, transitions };
  }

  it('US-008: takes the live-project lock inside the insertion transaction, before the insert', async () => {
    const { service, repo, at } = setup();
    await service.dispatch('u', 'p', { repoId: 'r', command: 'RUN', feature: 'secret', maxCostUsd: 5 });
    expect(repo.lockLiveProject).toHaveBeenCalledWith('p');
    expect(at.lockInside).toBe(true);
    expect(repo.lockLiveProject.mock.invocationCallOrder[0]).toBeLessThan(repo.createJob.mock.invocationCallOrder[0]);
  });

  it.each([undefined, 'thread.plan', 'thread.run'] as const)('AC-4/5: records dispatch once, in transaction after activity, key %s', async (auditKey) => {
    const { service, record, order } = setup();
    await service.dispatch('u', 'p', { repoId: 'r', command: 'RUN', feature: 'secret', maxCostUsd: 5 }, { auditKey });
    expect(record).toHaveBeenCalledExactlyOnceWith({ key: auditKey ?? 'fleet.job.dispatch', resourceType: 'fleet-job', resourceId: 'j', projectId: 'p', summary: 'RUN on repo r' });
    expect(order).toEqual(['create', 'activity', 'audit']);
  });

  it('includes only thread and schedule identifiers in dispatch summary', async () => {
    const { service, record } = setup({ ...job, threadId: 't', scheduleId: 's' });
    await service.dispatch('u', 'p', { repoId: 'r', command: 'RUN', feature: 'secret', maxCostUsd: 5 }, { threadId: 't', scheduleId: 's' });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ summary: 'RUN on repo r, thread t, schedule s' }));
  });

  it('US-002 AC-2: records the user canceller in the QUEUED transition patch', async () => {
    const { service, transitions } = setup({ ...job, state: 'QUEUED', requestedById: 'u1' });
    await service.cancel('u1', 'p', 'j', true);
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({
      to: 'CANCELLED', extra: { cancelRequestedById: 'u1', cancelRequestedByType: 'USER' },
    }));
  });

  it('US-002 AC-3: records the agent canceller type in the QUEUED transition patch', async () => {
    const { service, transitions } = setup({ ...job, state: 'QUEUED', requestedById: 'agent_12345678901234567890' });
    await runWithActor({ type: 'AGENT', id: 'agent_12345678901234567890' }, () => service.cancel('agent_12345678901234567890', 'p', 'j', true));
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({
      to: 'CANCELLED', extra: expect.objectContaining({ cancelRequestedByType: 'AGENT' }),
    }));
  });

  it('US-002 AC-4: records user identity for an ASSIGN that is still unacked', async () => {
    const { service, repo, transitions } = setup({ ...job, state: 'ASSIGNED', requestedById: 'u1' });
    repo.findPendingCommand.mockResolvedValue({ id: 'assign' });
    await service.cancel('u1', 'p', 'j', true);
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({
      to: 'CANCELLED', extra: expect.objectContaining({ cancelRequestedById: 'u1' }),
    }));
  });

  it('US-002 AC-5: writes requested cancellation timestamp and actor together', async () => {
    const { service, repo } = setup({ ...job, state: 'RUNNING', requestedById: 'u1', runnerId: 'runner' });
    await service.cancel('u1', 'p', 'j', true);
    expect(repo.update).toHaveBeenCalledWith('j', expect.objectContaining({
      cancelRequestedAt: expect.any(Date), cancelRequestedById: 'u1', cancelRequestedByType: 'USER',
    }));
  });

  it('US-002 AC-6: cancelBeforeRunner records the canceller in its transition patch', async () => {
    const { service, transitions } = setup({ ...job, state: 'QUEUED' });
    await service.cancelBeforeRunner('u1', 'p', 'j', { key: 'thread.stop', resourceType: 'thread', resourceId: 't', projectId: 'p', summary: 'stop' });
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({
      to: 'CANCELLED', extra: expect.objectContaining({ cancelRequestedById: 'u1' }),
    }));
  });

  it('US-002 AC-13: cancelBeforeRunner refuses RUNNING jobs', async () => {
    const { service, transitions, repo } = setup({ ...job, state: 'RUNNING' });
    await expect(service.cancelBeforeRunner('u1', 'p', 'j', { key: 'thread.stop', resourceType: 'thread', resourceId: 't', projectId: 'p', summary: 'stop' })).resolves.toBe(false);
    expect(transitions.apply).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it.each(['QUEUED', 'ASSIGNED', 'RUNNING'] as const)('audits cancel from %s', async (state) => {
    const { service, record, repo } = setup({ ...job, state, runnerId: 'runner' });
    if (state === 'ASSIGNED') repo.findPendingCommand.mockResolvedValue({ id: 'assign' });
    await service.cancel('u', 'p', 'j', true);
    expect(record).toHaveBeenCalledExactlyOnceWith({ key: 'fleet.job.cancel', resourceType: 'fleet-job', resourceId: 'j', projectId: 'p', summary: `${['QUEUED', 'ASSIGNED'].includes(state) ? 'cancelled from' : 'cancel requested in'} ${state}` });
  });

  describe('cancel while UPLOADING (US-004)', () => {
    it('AC-1/2/3/4: rejects before command, update, or audit side effects', async () => {
      const { service, record, repo } = setup({ ...job, state: 'UPLOADING', runnerId: 'runner' });
      await expect(service.cancel('u', 'p', 'j', true)).rejects.toSatisfy((error: unknown) =>
        error instanceof ConflictAppException
          && error.prefix === 'fleet.jobState'
          && error.args.state === 'UPLOADING',
      );
      expect(repo.createCommand).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it('AC-5: rejects even when cancel was already requested', async () => {
      const { service } = setup({ ...job, state: 'UPLOADING', runnerId: 'runner', cancelRequestedAt: new Date() });
      await expect(service.cancel('u', 'p', 'j', true)).rejects.toSatisfy((error: unknown) =>
        error instanceof ConflictAppException && error.prefix === 'fleet.jobState',
      );
    });

    it('AC-6: requests one CANCEL for a RUNNING job', async () => {
      const { service, repo } = setup({ ...job, state: 'RUNNING', runnerId: 'runner' });
      await service.cancel('u', 'p', 'j', true);
      expect(repo.createCommand).toHaveBeenCalledTimes(1);
      expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'CANCEL' }));
    });
  });

  describe('cancelBeforeRunner (#428)', () => {
    const threadAudit = { key: 'thread.stop', resourceType: 'thread', resourceId: 't', projectId: 'p', summary: 'stop cancelled the queued turn' };

    it('cancels a QUEUED job server-side and records the job and thread audit entries in the transaction', async () => {
      const { service, record, order } = setup({ ...job, state: 'QUEUED' });
      await expect(service.cancelBeforeRunner('u', 'p', 'j', threadAudit)).resolves.toBe(true);
      expect(record).toHaveBeenNthCalledWith(1, expect.objectContaining({ key: 'fleet.job.cancel', summary: 'cancelled from QUEUED' }));
      expect(record).toHaveBeenNthCalledWith(2, threadAudit);
      expect(order).toEqual(['transition', 'audit', 'audit']);
    });

    it('cancels an ASSIGNED job whose ASSIGN was never acked', async () => {
      const { service, repo } = setup({ ...job, state: 'ASSIGNED', runnerId: 'runner' });
      repo.findPendingCommand.mockResolvedValue({ id: 'assign' });
      await expect(service.cancelBeforeRunner('u', 'p', 'j', threadAudit)).resolves.toBe(true);
    });

    it.each(['ASSIGNED', 'RUNNING', 'UPLOADING', 'CANCELLED', 'COMPLETED'] as const)('answers false for a job a runner holds or that ended (%s), writing nothing and throwing nothing', async (state) => {
      const { service, record, repo, order } = setup({ ...job, state, runnerId: 'runner' });
      await expect(service.cancelBeforeRunner('u', 'p', 'j', threadAudit)).resolves.toBe(false);
      expect(order).toEqual([]);
      expect(record).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
      expect(repo.createCommand).not.toHaveBeenCalled();
    });

    it('answers false for a missing job or one of another project', async () => {
      const { service, repo } = setup();
      await expect(service.cancelBeforeRunner('u', 'other', 'j', threadAudit)).resolves.toBe(false);
      repo.lockById.mockResolvedValue(null);
      await expect(service.cancelBeforeRunner('u', 'p', 'j', threadAudit)).resolves.toBe(false);
    });
  });

  it('AC-9: does not audit an already requested cancel', async () => {
    const { service, record } = setup({ ...job, state: 'RUNNING', runnerId: 'runner', cancelRequestedAt: new Date() });
    await service.cancel('u', 'p', 'j', true);
    expect(record).not.toHaveBeenCalled();
  });

  it('US-002 AC-8: requeue clears cancellation requester fields', async () => {
    const { service, transitions } = setup({ ...job, state: 'CANCELLED', cancelRequestedById: 'u1', cancelRequestedByType: 'USER' });
    await service.requeue('u1', 'p', 'j');
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({ extra: expect.objectContaining({
      cancelRequestedById: null, cancelRequestedByType: null,
    }) }));
  });

  it.each(['FAILED', 'CRASHED', 'CANCELLED'] as const)('audits requeue after transition from %s', async (state) => {
    const { service, record, order } = setup({ ...job, state });
    await service.requeue('u', 'p', 'j');
    expect(record).toHaveBeenCalledExactlyOnceWith({ key: 'fleet.job.requeue', resourceType: 'fleet-job', resourceId: 'j', projectId: 'p', summary: `requeued from ${state}` });
    expect(order).toEqual(['transition', 'audit']);
  });

  it('AC-6: propagates recorder failure before placement', async () => {
    const { service, record } = setup();
    record.mockRejectedValue(new Error('audit unavailable'));
    await expect(service.dispatch('u', 'p', { repoId: 'r', command: 'RUN', feature: 'secret', maxCostUsd: 5 })).rejects.toThrow('audit unavailable');
  });
});
