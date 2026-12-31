import { NotFoundAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import { RunnersService } from './runners.service';
import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';

const row = (over = {}) => ({
  id: 'r1', name: 'box', os: 'linux', arch: 'x64', labels: ['linux'], capacity: 1, threadCapacity: 2, capabilities: {},
  daemonVersion: '0.1.0', protocolVersion: 1, bootId: 'b', bootedAt: null, enabled: true, lastSeenAt: new Date(0),
  createdById: 'u1', createdAt: new Date(0), updatedAt: new Date(0), ...over,
});

describe('RunnersService', () => {
  const repo = { findRunnerById: vi.fn(), findRunnerPage: vi.fn(), updateRunner: vi.fn(), deleteRunner: vi.fn(), lockForUpdate: vi.fn(), lockForNoKeyUpdate: vi.fn(), countUnfinishedJobs: vi.fn(), requestReprobe: vi.fn(), requestRestart: vi.fn(), clearRestartRequest: vi.fn() };
  const activity = { record: vi.fn() };
  const jobs = { cancelForRunnerDisabled: vi.fn() };
  const live = { publish: vi.fn() };
  const notifier = { notify: vi.fn() };
  const jobRepo = { lockRunners: vi.fn(), findRunnerHeld: vi.fn() };
  const tx = { run: <T>(fn: () => Promise<T>) => fn(), isInTransaction: () => false };
  const service = new RunnersService(repo as never, activity as never, tx as never, testFleetConfig({ runnerOfflineSec: 90 }), mockAuditRecorder, jobs as never, live as never, notifier as never, jobRepo as never);

  beforeEach(() => {
    vi.clearAllMocks();
    jobs.cancelForRunnerDisabled.mockReset().mockResolvedValue({ cancelled: [], requested: [], live: [], wake: [] });
    live.publish.mockReset();
    notifier.notify.mockReset();
    jobRepo.lockRunners.mockReset().mockResolvedValue(['r1']);
    jobRepo.findRunnerHeld.mockReset().mockResolvedValue([]);
    tx.run = <T>(fn: () => Promise<T>) => fn();
  });

  it('404s an unknown runner', async () => {
    repo.findRunnerById.mockResolvedValue(null);
    await expect(service.get('nope')).rejects.toBeInstanceOf(NotFoundAppException);
  });

  it('computes online against FLEET_RUNNER_OFFLINE_SEC at the given time', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    repo.findRunnerById.mockResolvedValue(row({ lastSeenAt: new Date(now.getTime() - 90_000) }));
    expect((await service.get('r1', now)).online).toBe(true);
    repo.findRunnerById.mockResolvedValue(row({ lastSeenAt: new Date(now.getTime() - 90_001) }));
    expect((await service.get('r1', now)).online).toBe(false);
  });

  it('lists project summaries with online computed at the given time', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    repo.findRunnerPage.mockResolvedValue({
      total: 1, current: 1, size: 100, hasNext: false, hasPrev: false,
      records: [row({ lastSeenAt: now, capabilities: { profiles: { fast: {} } } })],
    });
    const page = await service.listSummaries({ current: 1, size: 100 }, now);
    expect(page.records).toEqual([expect.objectContaining({ id: 'r1', online: true, profiles: ['fast'] })]);
  });

  it('updates enabled/labels/capacity and records the change', async () => {
    repo.findRunnerById.mockResolvedValue(row());
    repo.updateRunner.mockResolvedValue(row({ enabled: false, labels: ['a', 'b'], capacity: 2 }));
    const dto = await service.update('u9', 'r1', { enabled: false, labels: ['b', 'a', 'a'], capacity: 2 });
    expect(repo.updateRunner).toHaveBeenCalledWith('r1', { enabled: false, labels: ['a', 'b'], capacity: 2 });
    expect(dto.enabled).toBe(false);
    expect(live.publish).toHaveBeenCalledWith([]);
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(jobs.cancelForRunnerDisabled).toHaveBeenCalledTimes(1);
    expect(jobs.cancelForRunnerDisabled).toHaveBeenCalledWith('r1', 'u9', expect.any(Date));
    expect(repo.updateRunner.mock.invocationCallOrder[0]).toBeLessThan(jobs.cancelForRunnerDisabled.mock.invocationCallOrder[0]);
    expect(activity.record).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'u9', action: 'runner.updated', entityId: 'r1', payload: { enabled: false, labels: ['a', 'b'], capacity: 2 } }));
    expect(mockAuditRecorder.record).toHaveBeenCalledWith({ key: 'fleet.runner.update', resourceType: 'fleet-runner', resourceId: 'r1', projectId: null, summary: 'fields: capacity, enabled, labels' });
  });

  it('locks the runner row before reading enabled, so a concurrent enable cannot slip between the read and the write (review B1)', async () => {
    repo.findRunnerById.mockResolvedValue(row());
    repo.updateRunner.mockResolvedValue(row({ enabled: false }));
    await service.update('u9', 'r1', { enabled: false });
    expect(repo.lockForNoKeyUpdate).toHaveBeenCalledWith('r1');
    // Review B4: an edit takes the key-share-compatible mode; only deletion keeps FOR UPDATE.
    expect(repo.lockForUpdate).not.toHaveBeenCalled();
    // The read only sees the state the lock held, and that read is what decides the cancellation.
    expect(repo.lockForNoKeyUpdate.mock.invocationCallOrder[0]).toBeLessThan(repo.findRunnerById.mock.invocationCallOrder[0]);
    expect(repo.findRunnerById.mock.invocationCallOrder[0]).toBeLessThan(repo.updateRunner.mock.invocationCallOrder[0]);
  });

  it('does not cancel when the runner was already disabled', async () => {
    repo.findRunnerById.mockResolvedValue(row({ enabled: false }));
    repo.updateRunner.mockResolvedValue(row({ enabled: false }));
    await service.update('u9', 'r1', { enabled: false });
    expect(jobs.cancelForRunnerDisabled).not.toHaveBeenCalled();
  });

  it('does not cancel when re-enabling a disabled runner', async () => {
    repo.findRunnerById.mockResolvedValue(row({ enabled: false }));
    repo.updateRunner.mockResolvedValue(row({ enabled: true }));
    await service.update('u9', 'r1', { enabled: true });
    expect(jobs.cancelForRunnerDisabled).not.toHaveBeenCalled();
  });

  it('does not cancel on a labels-only update', async () => {
    repo.findRunnerById.mockResolvedValue(row());
    repo.updateRunner.mockResolvedValue(row({ labels: ['x'] }));
    await service.update('u9', 'r1', { labels: ['x'] });
    expect(jobs.cancelForRunnerDisabled).not.toHaveBeenCalled();
  });

  it('publishes live events and wakes runners after the update transaction resolves', async () => {
    const event = { id: 'e1' };
    let committed = false;
    tx.run = async <T>(fn: () => Promise<T>) => {
      const value = await fn();
      committed = true;
      return value;
    };
    jobs.cancelForRunnerDisabled.mockResolvedValue({ cancelled: [], requested: [], live: [event], wake: ['r1'] });
    repo.findRunnerById.mockResolvedValue(row());
    repo.updateRunner.mockResolvedValue(row({ enabled: false }));
    live.publish.mockImplementation(() => expect(committed).toBe(true));
    notifier.notify.mockImplementation(() => expect(committed).toBe(true));
    await service.update('u9', 'r1', { enabled: false });
    expect(live.publish).toHaveBeenCalledWith([event]);
    expect(notifier.notify).toHaveBeenCalledWith('r1');
  });

  it('does not publish cancellation effects when the update transaction rejects', async () => {
    const event = { id: 'e1' };
    tx.run = async <T>(fn: () => Promise<T>) => { await fn(); throw new Error('commit failed'); };
    jobs.cancelForRunnerDisabled.mockResolvedValue({ cancelled: [], requested: [], live: [event], wake: ['r1'] });
    repo.findRunnerById.mockResolvedValue(row());
    repo.updateRunner.mockResolvedValue(row({ enabled: false }));
    await expect(service.update('u9', 'r1', { enabled: false })).rejects.toThrow('commit failed');
    expect(live.publish).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('carries threadCapacity through update to the repository and the response (US-002 AC5)', async () => {
    repo.findRunnerById.mockResolvedValue(row());
    repo.updateRunner.mockResolvedValue(row({ threadCapacity: 3 }));
    const dto = await service.update('u9', 'r1', { threadCapacity: 3 });
    expect(repo.updateRunner).toHaveBeenCalledWith('r1', { threadCapacity: 3 });
    expect(dto.threadCapacity).toBe(3);
  });

  it('US-005 AC-10: requesting a re-probe sets the column, audits it and wakes the runner', async () => {
    repo.requestReprobe.mockResolvedValue(true);
    const result = await service.requestReprobe('u1', 'r1');
    expect(repo.requestReprobe).toHaveBeenCalledWith('r1', expect.any(Date));
    expect(Date.parse(result.requestedAt)).not.toBeNaN();
    expect(result.requestedAt).toBe(new Date(repo.requestReprobe.mock.calls[0]?.[1] as Date).toISOString());
    expect(mockAuditRecorder.record).toHaveBeenCalledWith({
      key: 'fleet.runner.update', resourceType: 'fleet-runner', resourceId: 'r1', projectId: null, summary: 'reprobe requested',
    });
    expect(notifier.notify).toHaveBeenCalledWith('r1');
  });

  it('US-005 AC-11: 404s a re-probe for an unknown runner and wakes nobody', async () => {
    repo.requestReprobe.mockResolvedValue(false);
    await expect(service.requestReprobe('u1', 'missing')).rejects.toBeInstanceOf(NotFoundAppException);
    expect(mockAuditRecorder.record).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('US-005: wakes the runner only after the re-probe transaction commits', async () => {
    let committed = false;
    tx.run = async <T>(fn: () => Promise<T>) => {
      const value = await fn();
      committed = true;
      return value;
    };
    repo.requestReprobe.mockResolvedValue(true);
    notifier.notify.mockImplementation(() => expect(committed).toBe(true));
    await service.requestReprobe('u1', 'r1');
    expect(notifier.notify).toHaveBeenCalledWith('r1');
  });

  it('deletes and records', async () => {
    repo.findRunnerById.mockResolvedValue(row());
    repo.countUnfinishedJobs.mockResolvedValue(0);
    await service.remove('u9', 'r1');
    expect(repo.lockForUpdate).toHaveBeenCalledWith('r1');
    expect(repo.deleteRunner).toHaveBeenCalledWith('r1');
    expect(activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'runner.deleted', entityId: 'r1', payload: { name: 'box' } }));
    expect(mockAuditRecorder.record).toHaveBeenCalledWith({ key: 'fleet.runner.delete', resourceType: 'fleet-runner', resourceId: 'r1', projectId: null, summary: 'deleted' });
  });

  it('409s a runner with unfinished or pinned jobs', async () => {
    repo.findRunnerById.mockResolvedValue(row());
    repo.countUnfinishedJobs.mockResolvedValue(2);
    await expect(service.remove('u9', 'r1')).rejects.toBeInstanceOf(ConflictAppException);
    expect(repo.deleteRunner).not.toHaveBeenCalled();
  });

  /** operator-actions US-009: a stored capabilities blob, as `parseCapabilitiesCore` accepts it. */
  const caps = (over: Record<string, unknown> = {}) => ({
    nax: { version: '0.83.0', protocols: ['native'] },
    sandbox: { available: true, probedAt: '2026-10-01T00:00:00.000Z' },
    profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'], restart: true, ...over,
  });

  it('US-009: stamps the restart request for an online supervised runner holding only ignored cancels', async () => {
    const now = new Date('2027-03-01T12:00:00.000Z');
    const ignoredBefore = new Date(now.getTime() - 600_000);
    const cancelAt = new Date(now.getTime() - 650_000);
    repo.findRunnerById.mockResolvedValue(row({ lastSeenAt: now, capabilities: caps() }));
    repo.requestRestart.mockResolvedValue(true);
    jobRepo.findRunnerHeld.mockResolvedValue([{ id: 'j1', state: 'RUNNING', cancelRequestedAt: cancelAt }]);

    await expect(service.requestOperatorRestart('r1', ignoredBefore, now)).resolves.toEqual({
      name: 'box', bootId: 'b', ignoredCancels: 1, oldestCancelAt: cancelAt,
    });
    // The runner's row is locked before the jobs it holds are read.
    expect(jobRepo.lockRunners).toHaveBeenCalledWith(['r1']);
    expect(jobRepo.lockRunners.mock.invocationCallOrder[0]).toBeLessThan(jobRepo.findRunnerHeld.mock.invocationCallOrder[0]);
    expect(repo.requestRestart).toHaveBeenCalledWith('r1', now, 'b');
  });

  it('US-009: writes nothing when the runner may not be restarted or holds a job that is no ignored cancel', async () => {
    const now = new Date('2027-03-01T12:00:00.000Z');
    const ignoredBefore = new Date(now.getTime() - 600_000);
    const cancelAt = new Date(now.getTime() - 650_000);
    const ignored = { id: 'j1', state: 'RUNNING', cancelRequestedAt: cancelAt };
    const cases: Array<[string, ReturnType<typeof row>, unknown[]]> = [
      ['without restart', row({ lastSeenAt: now, capabilities: caps({ restart: undefined }) }), [ignored]],
      ['disabled', row({ lastSeenAt: now, enabled: false, capabilities: caps() }), [ignored]],
      ['offline', row({ lastSeenAt: new Date(now.getTime() - 90_001), capabilities: caps() }), [ignored]],
      ['holding nothing', row({ lastSeenAt: now, capabilities: caps() }), []],
      ['holding an uncancelled job', row({ lastSeenAt: now, capabilities: caps() }), [ignored, { id: 'j2', state: 'RUNNING', cancelRequestedAt: null }]],
      ['holding an uploading job', row({ lastSeenAt: now, capabilities: caps() }), [ignored, { id: 'j3', state: 'UPLOADING', cancelRequestedAt: cancelAt }]],
      ['holding a cancel after the cutoff', row({ lastSeenAt: now, capabilities: caps() }), [ignored, { id: 'j4', state: 'ASSIGNED', cancelRequestedAt: new Date(now.getTime() - 599_000) }]],
    ];

    for (const [name, runnerRow, held] of cases) {
      repo.findRunnerById.mockResolvedValue(runnerRow);
      jobRepo.findRunnerHeld.mockResolvedValue(held);
      await expect(service.requestOperatorRestart('r1', ignoredBefore, now), name).resolves.toBeNull();
    }
    expect(repo.requestRestart).not.toHaveBeenCalled();
  });

  it('US-009: reads the boot id a restart settles against, wakes through the notifier and clears a request', async () => {
    repo.findRunnerById.mockResolvedValue(row({ bootId: 'boot-7' }));
    await expect(service.restartState('r1')).resolves.toEqual({ bootId: 'boot-7' });
    // Review B5: the boot is read under the runner's row lock, so a boot that arrives at the boundary is seen.
    expect(jobRepo.lockRunners).toHaveBeenCalledWith(['r1']);
    const lockedAt = jobRepo.lockRunners.mock.invocationCallOrder.at(-1) as number;
    const readAt = repo.findRunnerById.mock.invocationCallOrder.at(-1) as number;
    expect(lockedAt).toBeLessThan(readAt);
    repo.findRunnerById.mockResolvedValue(null);
    await expect(service.restartState('nope')).resolves.toBeNull();

    service.wakeRunner('r1');
    expect(notifier.notify).toHaveBeenCalledWith('r1');

    const requestedAt = new Date('2027-03-01T12:00:00.000Z');
    await service.clearRestartRequest('r1', requestedAt);
    expect(repo.clearRestartRequest).toHaveBeenCalledWith('r1', requestedAt);
  });
});
