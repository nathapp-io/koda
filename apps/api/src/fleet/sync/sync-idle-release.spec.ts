import { createMock } from '@golevelup/ts-vitest';
import type { IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { ThreadPressure } from '../jobs/placement.service';
import { IDLE_RELEASE_WINDOW_MS, SyncService } from './sync.service';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';

const pressure = { jobId: 'job-1', capacity: 2 } as ThreadPressure;

function harness() {
  const repository = createMock<IFleetJobRepository>();
  repository.findById.mockResolvedValue({ state: 'QUEUED', pinnedRunnerId: null } as never);
  const service = new SyncService(
    repository, createMock(), createMock(), createMock(), createMock(), createMock(),
    { syncWaitMs: 5_000 }, createMock(), createMock(), createMock(), createMock(), createMock(),
    createMock(), createMock<ChatThreadRepository>({ archivedThreadIds: async () => [] }), createMock(), createMock(), createMock(),
    createMock(), createMock(),
  );
  const reserve = (runnerId = 'runner-1') =>
    (service as unknown as { reserveIdleRelease(value: ThreadPressure, id: string): Promise<{ capacity: number } | { retryInMs: number } | undefined> })
      .reserveIdleRelease(pressure, runnerId);
  return { repository, reserve };
}

describe('SyncService idle-release claims', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('AC-4: claims an unpinned queued job and returns its capacity', async () => {
    const { reserve } = harness();
    await expect(reserve()).resolves.toEqual({ capacity: 2 });
  });

  it('AC-5, AC-6: reports remaining time without rereading a claimed job', async () => {
    const { reserve, repository } = harness();
    await reserve();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(reserve()).resolves.toEqual({ retryInMs: 3_000 });
    expect(repository.findById).toHaveBeenCalledTimes(1);
  });

  it('AC-7: does not claim a job that is no longer queued', async () => {
    const { reserve, repository } = harness();
    repository.findById.mockResolvedValue({ state: 'ASSIGNED', pinnedRunnerId: null } as never);
    await expect(reserve()).resolves.toBeUndefined();
  });

  it('AC-8: does not claim a job pinned to another runner', async () => {
    const { reserve, repository } = harness();
    repository.findById.mockResolvedValue({ state: 'QUEUED', pinnedRunnerId: 'other' } as never);
    await expect(reserve()).resolves.toBeUndefined();
  });

  it('AC-9: permits a new claim after the claim window expires', async () => {
    const { reserve } = harness();
    await reserve();
    await vi.advanceTimersByTimeAsync(IDLE_RELEASE_WINDOW_MS);
    await expect(reserve()).resolves.toEqual({ capacity: 2 });
  });

  it('AC-10: a stale timer cannot delete a newer claim', async () => {
    const { reserve } = harness();
    const timers: Array<() => void> = [];
    const original = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, delayMs?: number) => {
      timers.push(handler);
      return original(handler, delayMs);
    }) as typeof setTimeout);
    await reserve();
    vi.setSystemTime(Date.now() + 5_001);
    await reserve();
    expect(timers).toHaveLength(2);
    timers[0]?.();
    await expect(reserve()).resolves.toEqual({ retryInMs: 5_000 });
  });

  it('AC-11: concurrent reads result in exactly one claim', async () => {
    const { reserve, repository } = harness();
    const finishReads: Array<(value: never) => void> = [];
    repository.findById.mockImplementation(() => new Promise(resolve => { finishReads.push(resolve); }) as never);
    const first = reserve('runner-1');
    const second = reserve('runner-2');
    finishReads.forEach(finishRead => finishRead({ state: 'QUEUED', pinnedRunnerId: null } as never));
    const results = await Promise.all([first, second]);
    expect(results.filter(result => result?.hasOwnProperty('capacity'))).toHaveLength(1);
    expect(results.filter(result => result?.hasOwnProperty('retryInMs'))).toHaveLength(1);
  });
});
