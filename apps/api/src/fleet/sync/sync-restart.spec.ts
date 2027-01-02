import { createMock } from '@golevelup/ts-vitest';
import type { ProjectMcpOAuthTokens } from '../../projects/mcp/oauth/project-mcp-oauth-tokens';
import type { IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { RunnerNotifier } from '../jobs/runner-notifier';
import type { SyncResponse } from '../common/protocol';
import { SyncService } from './sync.service';
import type { CommandAckProcessor } from './command-ack.processor';
import type { PlacementService } from '../jobs/placement.service';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';

// A current runner that reports its idle thread sessions, so its sync reaches the long-poll wait.
const base = { protocolVersion: 4, bootId: 'b1', daemonVersion: '1', freeSlots: 0, jobs: [], commandAcks: [], idleThreadSessions: 1 };

/**
 * operator-actions US-007: the restart request in the sync. The request column lives on the runner row, which
 * this service reaches only through the job repository and the notifier, so every collaborator but those two
 * is mocked and the repository answers what the row would.
 */
function harness() {
  const repository = createMock<IFleetJobRepository>();
  repository.recordRunnerSync.mockResolvedValue({ previousBootId: 'b1', enabled: true });
  repository.findPendingCommands.mockResolvedValue([]);
  repository.hasPendingReprobe.mockResolvedValue(false);
  repository.takeReprobeRequest.mockResolvedValue(false);
  repository.hasPendingRestart.mockResolvedValue(false);
  repository.takeRestartRequest.mockResolvedValue(false);
  repository.hasPendingLeftoverStop.mockResolvedValue(false);
  repository.takeLeftoverStops.mockResolvedValue([]);
  const notifier = createMock<RunnerNotifier>();
  const service = new SyncService(
    repository, createMock(), createMock<CommandAckProcessor>({ process: async () => ({ live: [] }) }), createMock<PlacementService>(), createMock(), notifier,
    { syncWaitMs: 5_000 }, createMock(), createMock(), createMock(), createMock(), createMock(),
    createMock(), createMock<ChatThreadRepository>({ archivedThreadIds: async () => [] }), createMock(), createMock(),
    createMock<ProjectMcpOAuthTokens>({ currentGrant: async () => ({ kind: 'not_oauth' }) }),
    createMock(), createMock(),
  );
  return {
    repository, notifier,
    sync: (runnerId = 'runner-1', signal?: AbortSignal, overrides: Record<string, unknown> = {}) =>
      service.sync(runnerId, { ...base, ...overrides }, signal) as Promise<SyncResponse>,
  };
}

describe('SyncService restart request', () => {
  it('AC-5: answers restart: true when the take cleared a request', async () => {
    const h = harness();
    h.repository.takeRestartRequest.mockResolvedValue(true);

    const response = await h.sync();

    expect(h.repository.takeRestartRequest).toHaveBeenCalledWith('runner-1', expect.any(Date), 'b1');
    expect(response.restart).toBe(true);
  });

  it('review B2: names the boot of this request in the take, never the boot stored at the moment of the take', async () => {
    // An outstanding poll of boot A and a poll of the boot that replaced it (B) can overlap: B records its boot,
    // the operator stamps the request for B, and then A's poll gets to its take. The boot filter has to be the
    // calling request's own boot, so A leaves the row untouched and B is the one that receives the request.
    const h = harness();
    h.repository.takeRestartRequest.mockResolvedValue(true);

    await h.sync('runner-1', undefined, { bootId: 'b2' });
    expect(h.repository.takeRestartRequest).toHaveBeenCalledWith('runner-1', expect.any(Date), 'b2');

    await h.sync('runner-1', undefined, { bootId: 'b1' });
    expect(h.repository.takeRestartRequest).toHaveBeenLastCalledWith('runner-1', expect.any(Date), 'b1');
  });

  it('takes the restart request last, right after the re-probe request', async () => {
    const h = harness();
    h.repository.takeReprobeRequest.mockResolvedValue(true);

    await h.sync();

    const reprobe = h.repository.takeReprobeRequest.mock.invocationCallOrder[0];
    const restart = h.repository.takeRestartRequest.mock.invocationCallOrder[0];
    expect(reprobe).toEqual(expect.any(Number));
    expect(restart).toEqual(expect.any(Number));
    expect(restart).toBeGreaterThan(reprobe);
  });

  it('AC-6: has no restart key in the answer when no request was taken', async () => {
    const h = harness();

    const response = await h.sync();

    // The absence below is the answer of a take that ran and found nothing, not of a take that never ran.
    expect(h.repository.takeRestartRequest).toHaveBeenCalledWith('runner-1', expect.any(Date), 'b1');
    expect(Object.prototype.hasOwnProperty.call(response, 'restart')).toBe(false);
  });

  it('AC-6: a non-boolean truthy take result is not delivered', async () => {
    const h = harness();
    h.repository.takeRestartRequest.mockResolvedValue({} as never);

    const response = await h.sync();

    // Strictly `=== true`, like the re-probe: a mis-wired double must not put a `restart` key on the wire.
    expect(h.repository.takeRestartRequest).toHaveBeenCalledWith('runner-1', expect.any(Date), 'b1');
    expect(Object.prototype.hasOwnProperty.call(response, 'restart')).toBe(false);
  });

  it('AC-7: does not call takeRestartRequest when the runner closed the request', async () => {
    const h = harness();
    h.repository.takeRestartRequest.mockResolvedValue(true);

    const abort = new AbortController();
    abort.abort();
    const closed = await h.sync('runner-1', abort.signal);

    // The request is cleared into a response nobody reads, so it is left for the runner's next sync.
    expect(h.repository.takeRestartRequest).not.toHaveBeenCalled();
    expect(Object.prototype.hasOwnProperty.call(closed, 'restart')).toBe(false);

    // Positive control: the same harness with a live request does take it, so the skip above is the abort's.
    expect((await h.sync()).restart).toBe(true);
  });

  it('AC-8: the wait predicate answers true while a restart request is pending', async () => {
    const h = harness();
    h.repository.hasPendingRestart.mockResolvedValue(true);

    await h.sync();

    expect(h.notifier.wait).toHaveBeenCalledOnce();
    const ready = h.notifier.wait.mock.calls[0]?.[2];
    if (!ready) throw new Error('wait was called without a ready predicate');
    await expect(ready()).resolves.toBe(true);
    expect(h.repository.hasPendingRestart).toHaveBeenCalledWith('runner-1', expect.any(Date));
  });

  it('AC-8: the wait predicate answers false when no request is pending', async () => {
    const h = harness();

    await h.sync();

    const ready = h.notifier.wait.mock.calls[0]?.[2];
    if (!ready) throw new Error('wait was called without a ready predicate');
    await expect(ready()).resolves.toBe(false);
    // The predicate asked, so the false above is the repository's answer and not a missing branch.
    expect(h.repository.hasPendingRestart).toHaveBeenCalledWith('runner-1', expect.any(Date));
  });

  it('AC-3: leaves leftover stop request pending when the runner closed the request', async () => {
    const h = harness();
    const take = vi.fn(async () => ['job-1']);
    (h.repository as unknown as IFleetJobRepository & { takeLeftoverStops: typeof take }).takeLeftoverStops = take;
    const abort = new AbortController();
    abort.abort();

    const response = await h.sync('runner-1', abort.signal);

    expect(take).not.toHaveBeenCalled();
    expect(Object.hasOwn(response, 'stopLeftovers')).toBe(false);
  });

  it('AC-4: leftover stop request wakes the long poll', async () => {
    const h = harness();
    const hasPending = vi.fn(async () => true);
    const take = vi.fn(async (): Promise<string[]> => []);
    (h.repository as unknown as IFleetJobRepository & { hasPendingLeftoverStop: typeof hasPending }).hasPendingLeftoverStop = hasPending;
    (h.repository as unknown as IFleetJobRepository & { takeLeftoverStops: typeof take }).takeLeftoverStops = take;

    await h.sync();

    const ready = h.notifier.wait.mock.calls[0]?.[2];
    if (!ready) throw new Error('wait was called without a ready predicate');
    await expect(ready()).resolves.toBe(true);
    expect(hasPending).toHaveBeenCalledWith('runner-1', expect.any(Date));
  });

  it('AC-1: returns ids from the atomic take after restart delivery', async () => {
    const h = harness();
    h.repository.takeRestartRequest.mockResolvedValue(true);
    h.repository.takeLeftoverStops.mockResolvedValue(['job-1', 'job-2']);

    const response = await h.sync();

    expect(response).toMatchObject({ restart: true, stopLeftovers: ['job-1', 'job-2'] });
    expect(h.repository.takeLeftoverStops.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.repository.takeRestartRequest.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('AC-5: omits stopLeftovers when the take returns no ids', async () => {
    const h = harness();
    const take = vi.fn(async () => []);
    (h.repository as unknown as IFleetJobRepository & { takeLeftoverStops: typeof take }).takeLeftoverStops = take;

    const response = await h.sync();

    expect(take).toHaveBeenCalledWith('runner-1', expect.any(Date));
    expect(Object.hasOwn(response, 'stopLeftovers')).toBe(false);
  });
});
