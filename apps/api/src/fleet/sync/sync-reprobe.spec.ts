import { createMock } from '@golevelup/ts-vitest';
import type { ProjectMcpOAuthTokens } from '../../projects/mcp/oauth/project-mcp-oauth-tokens';
import type { IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { RunnerNotifier } from '../jobs/runner-notifier';
import type { SyncResponse } from '../common/protocol';
import { SyncService } from './sync.service';
import type { CommandAckProcessor } from './command-ack.processor';
import type { PlacementService } from '../jobs/placement.service';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';

// A current runner reports its idle thread sessions; the release tests need one to release.
const base = { protocolVersion: 4, bootId: 'b1', daemonVersion: '1', freeSlots: 0, jobs: [], commandAcks: [], idleThreadSessions: 1 };

/**
 * US-005: the long-poll readiness predicate and the atomic consumption of a re-probe request. The
 * harness leaves every collaborator but the job repository and the notifier mocked — the request
 * column lives on the runner row, which this service reaches only through those two methods.
 */
function harness(pressure?: number) {
  const repository = createMock<IFleetJobRepository>();
  repository.recordRunnerSync.mockResolvedValue({ previousBootId: 'b1', enabled: true });
  repository.findPendingCommands.mockResolvedValue([]);
  repository.hasPendingReprobe.mockResolvedValue(false);
  repository.takeReprobeRequest.mockResolvedValue(false);
  repository.findById.mockResolvedValue({ state: 'QUEUED' } as never);
  const notifier = createMock<RunnerNotifier>();
  const service = new SyncService(
    repository, createMock(), createMock<CommandAckProcessor>({ process: async () => ({ live: [] }) }), createMock<PlacementService>({ fillRunnerThreads: async () => pressure ? { jobId: 'j1', capacity: pressure } : undefined }), createMock(), notifier,
    { syncWaitMs: 5_000 }, createMock(), createMock(), createMock(), createMock(), createMock(),
    createMock(), createMock<ChatThreadRepository>({ archivedThreadIds: async () => [] }), createMock(), createMock(),
    createMock<ProjectMcpOAuthTokens>({ currentGrant: async () => ({ kind: 'not_oauth' }) }),
    createMock(), createMock(),
  );
  return {
    repository, notifier,
    sync: (runnerId = 'runner-1', signal?: AbortSignal) => service.sync(runnerId, { ...base }, signal) as Promise<SyncResponse>,
  };
}

describe('SyncService re-probe delivery', () => {
  it('only one concurrent runner receives a release request for an unpinned turn', async () => {
    const h = harness(2);
    const replies = await Promise.all([h.sync(), h.sync('runner-2')]);
    expect(replies.filter(reply => reply.threadCapacityPressure === 2)).toHaveLength(1);
  });

  it('does not evict when the queued job was assigned during the long poll', async () => {
    const h = harness(2);
    h.repository.findById.mockResolvedValue({ state: 'ASSIGNED' } as never);
    expect((await h.sync()).threadCapacityPressure).toBeUndefined();
  });

  it('delivers thread pressure promptly without waiting after a successful reservation', async () => {
    const h = harness(2);
    expect((await h.sync()).threadCapacityPressure).toBe(2);
    expect(h.notifier.wait).not.toHaveBeenCalled();
  });

  it('AC-7: an idle sync waits with a ready predicate that is true for a pending re-probe', async () => {
    const h = harness();
    h.repository.hasPendingReprobe.mockResolvedValue(true);
    await h.sync();

    expect(h.notifier.wait).toHaveBeenCalledOnce();
    const [runnerId, ms, ready] = h.notifier.wait.mock.calls[0] ?? [];
    expect(runnerId).toBe('runner-1');
    expect(ms).toBe(5_000);
    if (!ready) throw new Error('wait was called without a ready predicate');
    await expect(ready()).resolves.toBe(true);
    expect(h.repository.hasPendingReprobe).toHaveBeenCalledWith('runner-1');
  });

  it('AC-7: the same predicate answers true for a pending command, not only a re-probe', async () => {
    const h = harness();
    // The first deliver sees no command, so the sync is idle; the ready predicate then finds one.
    h.repository.findPendingCommands.mockResolvedValueOnce([]).mockResolvedValue([{ id: 'c1' }] as never);
    await h.sync();
    const ready = h.notifier.wait.mock.calls[0]?.[2];
    if (!ready) throw new Error('wait was called without a ready predicate');
    await expect(ready()).resolves.toBe(true);
  });

  it('AC-8: a taken re-probe request is delivered as reprobe: true', async () => {
    const h = harness();
    h.repository.takeReprobeRequest.mockResolvedValue(true);
    const response = await h.sync();
    expect(h.repository.takeReprobeRequest).toHaveBeenCalledWith('runner-1');
    expect(response.reprobe).toBe(true);
  });

  it('AC-9: a non-boolean truthy take result is not delivered', async () => {
    const h = harness();
    h.repository.takeReprobeRequest.mockResolvedValue({} as never);
    const response = await h.sync();
    expect(h.repository.takeReprobeRequest).toHaveBeenCalledWith('runner-1');
    expect(Object.prototype.hasOwnProperty.call(response, 'reprobe')).toBe(false);
  });

  it('AC-9: no pending request leaves the reprobe key absent', async () => {
    const h = harness();
    const response = await h.sync();
    expect(h.repository.takeReprobeRequest).toHaveBeenCalledWith('runner-1');
    expect(Object.prototype.hasOwnProperty.call(response, 'reprobe')).toBe(false);
  });

  it('M2: a runner that went away during the wait does not take its re-probe or have commands marked delivered', async () => {
    const h = harness();
    const abort = new AbortController();
    h.repository.takeReprobeRequest.mockResolvedValue(true);
    h.notifier.wait.mockImplementation(async () => { abort.abort(); });
    await h.sync('runner-1', abort.signal);

    expect(h.repository.takeReprobeRequest).not.toHaveBeenCalled();
    // Only the pre-wait delivery ran; the post-wait one belongs to the runner's next, live request.
    expect(h.repository.findPendingCommands).toHaveBeenCalledOnce();
  });

  it('M2: the wait is handed the request signal', async () => {
    const h = harness();
    const abort = new AbortController();
    await h.sync('runner-1', abort.signal);
    expect(h.notifier.wait.mock.calls[0]?.[3]).toBe(abort.signal);
  });

  it('review F2: a request the runner already closed takes no idle-release claim', async () => {
    const h = harness(2);
    const abort = new AbortController();
    abort.abort();
    const closed = await h.sync('runner-1', abort.signal);
    expect(closed.threadCapacityPressure).toBeUndefined();
    // The claim was not spent on the dead request, so the runner's next, live request still gets the hint.
    expect((await h.sync()).threadCapacityPressure).toBe(2);
  });
});
