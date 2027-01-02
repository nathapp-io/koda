import { Logger } from '@nestjs/common';
import type { LiveFleetJobEvent } from '../../live/live-event';
import { currentContext, type ActionContext } from '../../action-context/action-context';
import { FleetSweeper } from './fleet-sweeper';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';

describe('FleetSweeper scheduling', () => {
  afterEach(() => vi.useRealTimers());

  it('starts a 30s interval only when enabled, and stops it on shutdown', () => {
    vi.useFakeTimers();
    const off = new FleetSweeper({} as never, {} as never, {} as never, {} as never, testFleetConfig({ sweepEnabled: false }), {} as never, {} as never, mockAuditRecorder);
    off.onModuleInit();
    expect(vi.getTimerCount()).toBe(0);
    const on = new FleetSweeper({} as never, {} as never, {} as never, {} as never, testFleetConfig({ sweepEnabled: true }), {} as never, {} as never, mockAuditRecorder);
    on.onModuleInit();
    expect(vi.getTimerCount()).toBe(1);
    on.onModuleDestroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('FleetSweeper background context (US-004)', () => {
  afterEach(() => vi.useRealTimers());

  it('AC-10: the interval callback scans for silent held jobs as SYSTEM/job', async () => {
    vi.useFakeTimers();
    const seen: Array<ActionContext | undefined> = [];
    const repo = {
      findSilentHeldIds: vi.fn(async () => {
        seen.push(currentContext());
        return [];
      }),
    };
    const sweeper = new FleetSweeper(
      repo as never, {} as never, {} as never, { run: (fn: () => unknown) => fn() } as never,
      testFleetConfig({ sweepEnabled: true }), {} as never, {} as never, mockAuditRecorder,
    );

    sweeper.onModuleInit();
    // The first ticks fall into the grace after the start: every runner looks silent until it syncs again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    sweeper.onModuleDestroy();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.actor).toEqual({ type: 'SYSTEM', id: 'job' });
  });
});

describe('FleetSweeper after the host slept', () => {
  afterEach(() => vi.useRealTimers());

  it('sweeps nothing until the runners had time to sync again', async () => {
    vi.useFakeTimers();
    const repo = { findSilentHeldIds: vi.fn(async () => []) };
    const sweeper = new FleetSweeper(
      repo as never, {} as never, {} as never, { run: (fn: () => unknown) => fn() } as never,
      testFleetConfig({ sweepEnabled: true }), {} as never, {} as never, mockAuditRecorder,
    );
    sweeper.onModuleInit();
    await vi.advanceTimersByTimeAsync(120_000);
    const before = repo.findSilentHeldIds.mock.calls.length;
    expect(before).toBeGreaterThan(0);

    // Ten minutes pass on the clock without a tick, as they do for a process on a sleeping host.
    vi.setSystemTime(Date.now() + 600_000);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(repo.findSilentHeldIds).toHaveBeenCalledTimes(before);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(repo.findSilentHeldIds.mock.calls.length).toBeGreaterThan(before);
    sweeper.onModuleDestroy();
  });
});

describe('FleetSweeper tick (S1.5 2a: job leaves RUNNING)', () => {
  it('crashes a silent runner-held job and publishes the job live event (plan D263)', async () => {
    const NOW = new Date('2026-10-03T10:00:00.000Z');

    const JOB_LIVE: LiveFleetJobEvent = { id: 'e1', type: 'fleet_job', projectId: 'p1', jobId: 'job-1', state: 'CRASHED', at: NOW.toISOString() };
    const job = { id: 'job-1', projectId: 'p1', runnerId: 'r1', state: 'RUNNING' };
    vi.mocked(mockAuditRecorder.record).mockClear();
    const repo = {
      findSilentHeldIds: vi.fn(async () => ['job-1']),
      lockById: vi.fn(async () => job),
      findPlacementRunners: vi.fn(async () => [{ lastSeenAt: new Date(0) }]),
    };
    const transitions = { apply: vi.fn(async () => ({ job, live: JOB_LIVE })) };
    const live = { publish: vi.fn() };
    const ticketEffects = { onTerminal: vi.fn() };
    const sweeper = new FleetSweeper(
      repo as never, transitions as never, live as never, { run: (fn: () => unknown) => fn() } as never,
      testFleetConfig({ sweepEnabled: true, jobCrashSec: 60 }), { attribute: vi.fn() } as never, ticketEffects as never, mockAuditRecorder,
    );
    await expect(sweeper.sweep(NOW)).resolves.toBe(1);
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({ job, to: 'CRASHED', by: 'server', reason: 'runner silent' }));
    expect(mockAuditRecorder.record).toHaveBeenCalledWith({
      key: 'system.job.crash-silent-runner', resourceType: 'fleet-job', resourceId: job.id,
      projectId: job.projectId, summary: 'RUNNING -> CRASHED',
    });
    expect(live.publish).toHaveBeenCalledWith([JOB_LIVE]);
    expect(ticketEffects.onTerminal).toHaveBeenCalledWith([job.id]);
  });

  it('US-002 AC-1..4 isolates a transition failure, counts only success, and logs only its name', async () => {
    const now = new Date('2026-10-03T10:00:00.000Z');
    const jobs = ['j1', 'j2'].map((id) => ({ id, projectId: 'p1', runnerId: 'r1', state: 'RUNNING' }));
    const repo = {
      findSilentHeldIds: vi.fn().mockResolvedValue(['j1', 'j2']),
      lockById: vi.fn(async (id: string) => jobs.find((job) => job.id === id)),
      findPlacementRunners: vi.fn().mockResolvedValue([{ lastSeenAt: new Date(0) }]),
    };
    const transitionError = Object.assign(new Error('secret-detail'), { name: 'TransitionError' });
    const transitions = { apply: vi.fn(async ({ job }: { job: (typeof jobs)[number] }) => {
      if (job.id === 'j1') throw transitionError;
      return { job, live: { id: 'e2', type: 'fleet_job', projectId: 'p1', jobId: 'j2', state: 'CRASHED', at: now.toISOString() } as LiveFleetJobEvent };
    }) };
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    const sweeper = new FleetSweeper(repo as never, transitions as never, { publish: vi.fn() } as never,
      { run: (fn: () => unknown) => fn() } as never, testFleetConfig({ jobCrashSec: 60 }),
      { attribute: vi.fn() } as never, { onTerminal: vi.fn() } as never, mockAuditRecorder);

    await expect(sweeper.sweep(now)).resolves.toBe(1);

    expect(transitions.apply).toHaveBeenCalledTimes(2);
    expect(transitions.apply).toHaveBeenLastCalledWith(expect.objectContaining({ job: jobs[1], to: 'CRASHED' }));
    expect(warn).toHaveBeenCalledWith('Silent-runner crash of job j1 failed: TransitionError');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret-detail');
    // The global test setup owns the no-op Logger spies for the whole file (US-002 M1): restoring this
    // one would put the real Nest logger back for every later test here, so clear it instead.
    warn.mockClear();
  });

  it('US-002 M1: the shared no-op logger spies still guard the cases after an isolation case', () => {
    // The suite's global setup mocks every Logger.prototype method to a no-op. A case that restores its
    // own spy hands the real Nest logger back to everything that runs after it in this file.
    expect(vi.isMockFunction(Logger.prototype.warn)).toBe(true);
    expect(vi.isMockFunction(Logger.prototype.error)).toBe(true);
  });

  it('US-002 AC-5 continues after an item lock failure', async () => {
    const now = new Date('2026-10-03T10:00:00.000Z');
    const job = { id: 'j2', projectId: 'p1', runnerId: 'r1', state: 'RUNNING' };
    const repo = {
      findSilentHeldIds: vi.fn().mockResolvedValue(['j1', 'j2']),
      lockById: vi.fn(async (id: string) => { if (id === 'j1') throw new Error('lock failed'); return job; }),
      findPlacementRunners: vi.fn().mockResolvedValue([{ lastSeenAt: new Date(0) }]),
    };
    const transitions = { apply: vi.fn(async () => ({ job, live: {} as LiveFleetJobEvent })) };
    const sweeper = new FleetSweeper(repo as never, transitions as never, { publish: vi.fn() } as never,
      { run: (fn: () => unknown) => fn() } as never, testFleetConfig({ jobCrashSec: 60 }),
      { attribute: vi.fn() } as never, { onTerminal: vi.fn() } as never, mockAuditRecorder);

    await expect(sweeper.sweep(now)).resolves.toBe(1);
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({ job, to: 'CRASHED' }));
  });
});
