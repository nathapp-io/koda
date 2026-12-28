import { Logger } from '@nestjs/common';
import { createMock } from '@golevelup/ts-vitest';
import type { IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { JobReportProcessor } from './job-report.processor';
import type { RunnerNotifier } from '../jobs/runner-notifier';
import type { SyncResponse } from '../common/protocol';
import { SyncService } from './sync.service';
import type { CommandAckProcessor } from './command-ack.processor';
import type { PlacementService } from '../jobs/placement.service';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import type { ProjectMcpOAuthTokens } from '../../projects/mcp/oauth/project-mcp-oauth-tokens';

const base = { protocolVersion: 4, bootId: 'b1', daemonVersion: '1', freeSlots: 0, jobs: [], commandAcks: [] };

function harness(options: { pressure?: number; idleThreadSessions?: number; syncWaitMs?: number } = {}) {
  const repository = createMock<IFleetJobRepository>();
  repository.recordRunnerSync.mockResolvedValue({ previousBootId: 'b1', enabled: true });
  repository.findPendingCommands.mockResolvedValue([]);
  repository.hasPendingReprobe.mockResolvedValue(false);
  repository.takeReprobeRequest.mockResolvedValue(false);
  repository.findById.mockResolvedValue({ state: 'QUEUED', pinnedRunnerId: null } as never);
  const notifier = createMock<RunnerNotifier>();
  const reports = createMock<JobReportProcessor>();
  reports.process.mockImplementation(async (_runnerId, report) => ({ ack: { jobId: report.jobId, ackedSeq: 0 }, unknown: false, live: [] }));
  const logger = vi.spyOn(Logger.prototype, 'warn');
  const service = new SyncService(
    repository, reports, createMock<CommandAckProcessor>({ process: async () => ({ live: [] }) }),
    createMock<PlacementService>({ fillRunnerThreads: async () => options.pressure ? { jobId: 'j1', capacity: options.pressure } : undefined }),
    createMock(), notifier, { syncWaitMs: options.syncWaitMs ?? 25_000 }, createMock(), createMock(), createMock(), createMock(), createMock(),
    createMock(), createMock<ChatThreadRepository>({ archivedThreadIds: async () => [] }), createMock(), createMock(),
    createMock<ProjectMcpOAuthTokens>({ currentGrant: async () => ({ kind: 'not_oauth' }) }),
    createMock(), createMock(),
  );
  const sync = (overrides: Record<string, unknown> = {}) => service.sync('runner-1', {
    ...base, ...(options.idleThreadSessions !== undefined ? { idleThreadSessions: options.idleThreadSessions } : {}), ...overrides,
  }) as Promise<SyncResponse>;
  return { repository, notifier, logger, sync };
}

describe('SyncService release-before-wait pipeline', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('AC-1: returns thread capacity when an idle runner can release a queued turn', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 1 });
    expect((await h.sync()).threadCapacityPressure).toBe(2);
  });

  it('AC-2: skips the idle wait after successfully reserving a release', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 1 });
    await h.sync();
    expect(h.notifier.wait).not.toHaveBeenCalled();
  });

  it('AC-3: does not look up the job when the runner reports no idle thread sessions', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 0 });
    await h.sync();
    expect(h.repository.findById).not.toHaveBeenCalled();
  });

  it('AC-4: uses the normal sync wait when the runner reports no idle thread sessions', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 0, syncWaitMs: 7_000 });
    await h.sync();
    expect(h.notifier.wait).toHaveBeenCalledWith('runner-1', 7_000, expect.any(Function), undefined);
  });

  it('AC-5 (review L1): an older runner that omits its idle-session count gets no release hint and the normal wait', async () => {
    const h = harness({ pressure: 2, syncWaitMs: 7_000 });
    expect((await h.sync()).threadCapacityPressure).toBeUndefined();
    expect(h.notifier.wait).toHaveBeenCalledWith('runner-1', 7_000, expect.any(Function), undefined);
  });

  it('AC-6: waits only for the remaining claim time', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 1, syncWaitMs: 25_000 });
    await h.sync();
    await vi.advanceTimersByTimeAsync(2_000);
    await h.sync();
    expect(h.notifier.wait).toHaveBeenCalledWith('runner-1', 3_000, expect.any(Function), undefined);
  });

  it('AC-7: caps the remaining claim time at syncWaitMs', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 1, syncWaitMs: 1_000 });
    await h.sync();
    await vi.advanceTimersByTimeAsync(2_000);
    await h.sync();
    expect(h.notifier.wait).toHaveBeenCalledWith('runner-1', 1_000, expect.any(Function), undefined);
  });

  it('AC-8: waits normally when the queued job has already been assigned', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 1, syncWaitMs: 7_000 });
    h.repository.findById.mockResolvedValue({ state: 'ASSIGNED' } as never);
    await h.sync();
    expect(h.notifier.wait).toHaveBeenCalledWith('runner-1', 7_000, expect.any(Function), undefined);
  });

  it('AC-9: warns when reservation lookup rejects', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 1 });
    h.repository.findById.mockRejectedValue(new Error('lookup failed'));
    await h.sync();
    expect(h.logger).toHaveBeenCalledWith('Could not recheck queued turn for idle release');
  });

  it('AC-10: waits normally when reservation lookup rejects', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 1, syncWaitMs: 7_000 });
    h.repository.findById.mockRejectedValue(new Error('lookup failed'));
    await h.sync();
    expect(h.notifier.wait).toHaveBeenCalledWith('runner-1', 7_000, expect.any(Function), undefined);
  });

  it('AC-11: waits normally when placement reports no pressure', async () => {
    const h = harness({ syncWaitMs: 7_000 });
    await h.sync();
    expect(h.notifier.wait).toHaveBeenCalledWith('runner-1', 7_000, expect.any(Function), undefined);
    expect(h.repository.findById).not.toHaveBeenCalled();
  });

  it('AC-12: returns thread capacity for a job-ack sync without waiting', async () => {
    const h = harness({ pressure: 2, idleThreadSessions: 1 });
    const response = await h.sync({ jobs: [{ jobId: 'job-ack', leaseEpoch: 1, events: [] }] });
    expect(response.jobAcks).toEqual([{ jobId: 'job-ack', ackedSeq: 0 }]);
    expect(response.threadCapacityPressure).toBe(2);
    expect(h.notifier.wait).not.toHaveBeenCalled();
  });

  it('answers a command-ack-only sync at once instead of long-polling it (branch fix B3)', async () => {
    // The runner holds a command-ack request open (its non-idle rule: a wake cannot abort it), so a turn that
    // completes while the API waited would not wake the loop and the idle count would arrive one poll late. With
    // pressure and no idle session there is nothing to reserve and nothing to deliver, so the answer is immediate
    // and the runner's next request is the abortable idle poll the completion can wake.
    const h = harness({ pressure: 2, idleThreadSessions: 0, syncWaitMs: 7_000 });
    const response = await h.sync({ commandAcks: [{ commandId: 'c1', leaseEpoch: 1, result: 'ok' }] });
    expect(response.commands).toEqual([]);
    expect(response.threadCapacityPressure).toBeUndefined();
    expect(h.notifier.wait).not.toHaveBeenCalled();
  });

  it('answers a sync that only carries a housekeeping report at once instead of long-polling it (#800)', async () => {
    // As with a command ack, the runner cannot abort this request, so what a job asks for next would wait out the poll.
    const h = harness({ syncWaitMs: 7_000 });
    const response = await h.sync({ housekeeping: { removedWorktrees: [] } });
    expect(response.commands).toEqual([]);
    expect(h.notifier.wait).not.toHaveBeenCalled();
  });
});
