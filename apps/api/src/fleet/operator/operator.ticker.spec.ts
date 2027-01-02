/**
 * `reflect-metadata` is loaded first: `@SystemWriter` writes the run's key through
 * `Reflect.defineMetadata` and `runAsSystemWriter` reads it back.
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { currentContext } from '../../action-context/action-context';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import type { AuditRecordInput } from '../../audit/audit-recorder.service';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { AttentionCheck, FleetDashboardService } from '../dashboard/dashboard.service';
import type { AttentionItem, AttentionKind } from '../dashboard/dashboard.types';
import { OPERATOR_CHECK_IDS, type IOperatorRepository, type OperatorCheckRecord } from './domain/operator.domain';
import type { OperatorActions } from './operator-actions';
import { OperatorTicker } from './operator.ticker';

/** Run time, five minutes after the frozen harness boot time. */
const NOW = new Date('2027-03-01T12:00:00Z');

const item = (kind: AttentionKind, key: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  key,
  kind,
  severity: 'warning',
  subjectType: kind === 'job_silent' ? 'job' : 'runner',
  subjectId: key.slice(key.indexOf(':') + 1),
  subjectName: 'subject',
  projectSlug: null,
  since: '2027-03-01T11:55:00.000Z',
  ...over,
});

const RUNNER = item('runner_unhealthy', 'runner_unhealthy:r1');
const SILENT = item('job_silent', 'job_silent:j1');

const checkRow = (id: AttentionKind, over: Partial<OperatorCheckRecord> = {}): OperatorCheckRecord => ({
  id, enabled: true, lastRunAt: null, lastOutcome: null, ...over,
});

/** No read fails and nothing is open: each test overrides what it is about. */
function harness(over: {
  checks?: OperatorCheckRecord[];
  sweepEnabled?: boolean;
  runnerOfflineSec?: number;
  items?: AttentionItem[];
} = {}) {
  const repo = {
    listChecks: vi.fn<IOperatorRepository['listChecks']>(async () => over.checks ?? []),
    lockCheck: vi.fn<IOperatorRepository['lockCheck']>(async (id) => checkRow(id)),
    saveRun: vi.fn<IOperatorRepository['saveRun']>(async () => undefined),
    setEnabled: vi.fn<IOperatorRepository['setEnabled']>(async () => undefined),
    findOpen: vi.fn<IOperatorRepository['findOpen']>(async () => []),
    saveSeen: vi.fn<IOperatorRepository['saveSeen']>(async () => undefined),
    close: vi.fn<IOperatorRepository['close']>(async () => 0),
  };
  const dashboard = {
    attentionCheck: vi.fn<(now: Date) => Promise<AttentionCheck>>(async () => ({
      items: over.items ?? [RUNNER],
      partialKinds: new Set<AttentionKind>(),
    })),
  };
  const audit = { record: vi.fn<(entry: AuditRecordInput) => Promise<void>>(async () => undefined) };
  const actions = { run: vi.fn<(check: AttentionCheck, on: ReadonlySet<AttentionKind>, now: Date) => Promise<void>>(async () => undefined) };
  const txManager = {
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    getClient: () => undefined,
    isInTransaction: () => false,
  };
  // The frozen clock keeps this equal to the ticker's boot time.
  const start = Date.now();
  const config = testFleetConfig({
    sweepEnabled: over.sweepEnabled ?? false,
    runnerOfflineSec: over.runnerOfflineSec ?? 90,
  });
  const ticker = new OperatorTicker(
    repo as unknown as IOperatorRepository,
    dashboard as unknown as FleetDashboardService,
    txManager as never,
    config,
    audit as never,
    actions as unknown as OperatorActions,
  );
  return { ticker, repo, dashboard, audit, actions, start };
}

describe('OperatorTicker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Freeze before constructing any ticker so NOW stays past grace on any host date.
    vi.setSystemTime(new Date(NOW.getTime() - 5 * 60_000));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs as the operator system component the catalog key names', async () => {
    const h = harness();
    let seen: ReturnType<typeof currentContext>;
    h.dashboard.attentionCheck.mockImplementation(async () => {
      seen = currentContext();
      return { items: [], partialKinds: new Set<AttentionKind>() };
    });

    await h.ticker.run(NOW);

    expect(seen).toMatchObject({ actor: { type: 'SYSTEM', id: 'operator' }, origin: 'system' });
  });

  it('AC-5: a run inside the boot grace reads neither the dashboard nor a check', async () => {
    const h = harness({ runnerOfflineSec: 30 });

    // One second before the process start plus the offline threshold.
    const inside = new Date(h.start + 30_000 - 1_000);
    await expect(h.ticker.run(inside)).resolves.toEqual({ opened: 0, closed: 0 });

    expect(h.dashboard.attentionCheck).not.toHaveBeenCalled();
    expect(h.repo.lockCheck).not.toHaveBeenCalled();
  });

  it('AC-5: a run one second past the grace reads the dashboard', async () => {
    const h = harness({ runnerOfflineSec: 30 });

    await h.ticker.run(new Date(h.start + 30_000 + 1_000));

    expect(h.dashboard.attentionCheck).toHaveBeenCalledTimes(1);
  });

  it('AC-6: a run with all six checks off asks the dashboard nothing', async () => {
    const h = harness({ checks: OPERATOR_CHECK_IDS.map((id) => checkRow(id, { enabled: false })) });

    await expect(h.ticker.run(NOW)).resolves.toEqual({ opened: 0, closed: 0 });

    expect(h.dashboard.attentionCheck).not.toHaveBeenCalled();
    expect(h.repo.lockCheck).not.toHaveBeenCalled();
  });

  it('AC-7: a check that is off by the time it is locked is neither refreshed nor saved', async () => {
    const h = harness();
    h.repo.lockCheck.mockImplementation(async (id: AttentionKind) =>
      checkRow(id, { enabled: id !== 'job_silent' }),
    );

    await h.ticker.run(NOW);

    expect(h.repo.lockCheck).toHaveBeenCalledWith('job_silent');
    expect(h.repo.saveSeen.mock.calls.filter(([id]) => id === 'job_silent')).toEqual([]);
    expect(h.repo.saveRun.mock.calls.filter(([id]) => id === 'job_silent')).toEqual([]);
    // The other five checks still ran.
    expect(h.repo.saveRun.mock.calls.map(([id]) => id)).toEqual(
      OPERATOR_CHECK_IDS.filter((id) => id !== 'job_silent'),
    );
  });

  it('AC-8: a partial kind is saved as partial and closes no finding', async () => {
    const partial = harness({ items: [RUNNER, SILENT] });
    partial.dashboard.attentionCheck.mockResolvedValue({
      items: [RUNNER, SILENT],
      partialKinds: new Set<AttentionKind>(['job_silent']),
    });
    partial.repo.findOpen.mockImplementation(async (id) =>
      id === 'job_silent' ? [{ id: 'f-stale', key: 'job_silent:gone' }] : [],
    );

    await partial.ticker.run(NOW);

    expect(partial.repo.saveRun).toHaveBeenCalledWith('job_silent', NOW, 'partial');
    expect(partial.repo.close.mock.calls.flatMap(([ids]) => ids)).not.toContain('f-stale');

    // The same run of the same check, not partial, does close the finding the check no longer sees.
    const full = harness({ items: [RUNNER, SILENT] });
    full.repo.findOpen.mockImplementation(async (id) =>
      id === 'job_silent' ? [{ id: 'f-stale', key: 'job_silent:gone' }] : [],
    );

    await full.ticker.run(NOW);

    expect(full.repo.saveRun).toHaveBeenCalledWith('job_silent', NOW, 'ok');
    expect(full.repo.close).toHaveBeenCalledWith(['f-stale'], NOW, 'cleared');
  });

  it('AC-9: a run without trouble saves the outcome ok for each check that is on', async () => {
    const h = harness({ checks: [checkRow('job_silent', { enabled: false })] });

    await expect(h.ticker.run(NOW)).resolves.toEqual({ opened: 1, closed: 0 });

    const on = OPERATOR_CHECK_IDS.filter((id) => id !== 'job_silent');
    expect(h.repo.saveRun.mock.calls).toEqual(on.map((id) => [id, NOW, 'ok']));
  });

  it('AC-10: when the dashboard rejects, every check that is on is saved failed and nothing opens', async () => {
    const h = harness({ checks: [checkRow('job_silent', { enabled: false })] });
    h.dashboard.attentionCheck.mockRejectedValue(new Error('dashboard is down'));

    await expect(h.ticker.run(NOW)).resolves.toEqual({ opened: 0, closed: 0 });

    const on = OPERATOR_CHECK_IDS.filter((id) => id !== 'job_silent');
    expect(h.repo.saveRun.mock.calls).toEqual(on.map((id) => [id, NOW, 'failed']));
    expect(h.repo.lockCheck).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('AC-11: a check whose transaction throws is saved failed and the checks after it still run', async () => {
    const h = harness({ items: [SILENT, RUNNER] });
    h.repo.saveSeen.mockImplementation(async (id: AttentionKind) => {
      if (id === 'job_silent') throw new Error('save failed');
    });

    await expect(h.ticker.run(NOW)).resolves.toEqual({ opened: 1, closed: 0 });

    expect(h.repo.saveRun).toHaveBeenCalledWith('job_silent', NOW, 'failed');
    expect(h.repo.saveRun.mock.calls).not.toContainEqual(['job_silent', NOW, 'ok']);
    expect(h.audit.record.mock.calls.map(([entry]) => entry.resourceId)).not.toContain('job_silent');
    // Every check after the failed one ran and was saved.
    for (const id of OPERATOR_CHECK_IDS.slice(1)) {
      expect(h.repo.saveRun).toHaveBeenCalledWith(id, NOW, 'ok');
    }
  });

  it('AC-12: a second poll while the first waits for the dashboard answers at once and reads nothing', async () => {
    // No boot grace: `poll` reads the wall clock, and this harness is a moment old.
    const h = harness({ runnerOfflineSec: 0 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    h.dashboard.attentionCheck.mockImplementation(async () => {
      reached();
      await gate;
      return { items: [], partialKinds: new Set<AttentionKind>() };
    });

    const first = h.ticker.poll();
    await waiting;
    await expect(h.ticker.poll()).resolves.toBeUndefined();

    expect(h.dashboard.attentionCheck).toHaveBeenCalledTimes(1);
    release();
    await first;
    // Once the first poll settles, the next one runs again.
    await h.ticker.poll();
    expect(h.dashboard.attentionCheck).toHaveBeenCalledTimes(2);
  });

  it('AC-13: with sweeps on, the timer asks the dashboard once after 60 seconds', async () => {
    const h = harness({ sweepEnabled: true, runnerOfflineSec: 30 });

    h.ticker.onModuleInit();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.dashboard.attentionCheck).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.dashboard.attentionCheck).toHaveBeenCalledTimes(1);

    h.ticker.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.dashboard.attentionCheck).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('AC-14: with sweeps off, no timer arms and the dashboard is never asked', async () => {
    const h = harness({ sweepEnabled: false, runnerOfflineSec: 30 });

    h.ticker.onModuleInit();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);

    expect(h.dashboard.attentionCheck).not.toHaveBeenCalled();
  });

  it('writes a run that opened nothing as bookkeeping and records no audit entry', async () => {
    const h = harness({ items: [] });
    const reasons: Array<string | undefined> = [];
    h.repo.saveSeen.mockImplementation(async () => { reasons.push(currentBookkeepingReason()); });
    h.repo.saveRun.mockImplementation(async () => { reasons.push(currentBookkeepingReason()); });

    await expect(h.ticker.run(NOW)).resolves.toEqual({ opened: 0, closed: 0 });

    expect(h.audit.record).not.toHaveBeenCalled();
    // `lockCheck`, the refresh of the evidence and the last run of the check.
    expect(reasons).toContain('fleet.operator-check');
    expect(reasons.every((reason) => reason === 'fleet.operator-check')).toBe(true);
  });

  it('records one audit entry for a check that opened a finding, and one per opened finding', async () => {
    const h = harness({ items: [RUNNER, SILENT] });

    const result = await h.ticker.run(NOW);

    expect(result).toEqual({ opened: 2, closed: 0 });
    expect(h.audit.record.mock.calls.map(([entry]) => entry)).toEqual([
      expect.objectContaining({
        key: 'system.operator.check', resourceType: 'operator-check', resourceId: 'job_silent',
        summary: 'opened 1, closed 0',
      }),
      expect.objectContaining({
        key: 'system.operator.check', resourceType: 'operator-check', resourceId: 'runner_unhealthy',
        summary: 'opened 1, closed 0',
      }),
    ]);
  });

  it('AC-14: answers the opened and closed counts of its checks when the actions reject', async () => {
    const h = harness({ items: [RUNNER, SILENT] });
    h.actions.run.mockRejectedValue(new Error('the actions store is down'));
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(h.ticker.run(NOW)).resolves.toEqual({ opened: 2, closed: 0 });

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('the actions store is down'));
    // The checks' own counts are what the run answers, saved before the actions were asked.
    expect(h.repo.saveRun).toHaveBeenCalledWith('job_silent', NOW, 'ok');
  });

  it('AC-15: a run inside the boot grace does not call the actions, and one past it does', async () => {
    const h = harness({ runnerOfflineSec: 30 });

    await h.ticker.run(new Date(h.start + 30_000 - 1_000));
    expect(h.actions.run).not.toHaveBeenCalled();

    await h.ticker.run(new Date(h.start + 30_000 + 1_000));
    expect(h.actions.run).toHaveBeenCalledTimes(1);
  });

  it('AC-15: a run whose dashboard read rejects does not call the actions, and a run that read it does', async () => {
    const h = harness();
    h.dashboard.attentionCheck.mockRejectedValue(new Error('dashboard is down'));

    await expect(h.ticker.run(NOW)).resolves.toEqual({ opened: 0, closed: 0 });
    expect(h.actions.run).not.toHaveBeenCalled();

    h.dashboard.attentionCheck.mockResolvedValue({ items: [], partialKinds: new Set<AttentionKind>() });
    await h.ticker.run(NOW);
    expect(h.actions.run).toHaveBeenCalledTimes(1);
  });

  it('calls the actions once after the checks, with the checks that are on', async () => {
    const h = harness({ checks: [checkRow('job_silent', { enabled: false })], items: [SILENT] });
    const on = OPERATOR_CHECK_IDS.filter((id) => id !== 'job_silent');

    await h.ticker.run(NOW);

    expect(h.actions.run).toHaveBeenCalledTimes(1);
    expect(h.actions.run).toHaveBeenCalledWith(
      { items: [SILENT], partialKinds: new Set<AttentionKind>() },
      new Set(on),
      NOW,
    );
    // After its checks: every check was saved before the actions were asked.
    const lastSave = Math.max(...h.repo.saveRun.mock.invocationCallOrder);
    expect(h.actions.run.mock.invocationCallOrder[0]).toBeGreaterThan(lastSave);
  });

  it('calls the actions in every run that read the dashboard, even with nothing to act on', async () => {
    const h = harness({ items: [] });

    await h.ticker.run(NOW);

    expect(h.actions.run).toHaveBeenCalledTimes(1);
  });

  describe('after the host slept', () => {
    beforeEach(() => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    it('runs no check until a job had time to beat again', async () => {
      const h = harness();
      vi.setSystemTime(NOW);
      await h.ticker.poll();
      // The first poll already comes five minutes after the boot of the harness: its grace ends here.
      vi.setSystemTime(new Date(NOW.getTime() + 60_000));
      await h.ticker.poll();
      vi.setSystemTime(new Date(NOW.getTime() + 120_000));
      await h.ticker.poll();
      expect(h.actions.run).toHaveBeenCalledTimes(1);

      const woke = NOW.getTime() + 120_000 + 40 * 60_000;
      vi.setSystemTime(woke);
      await h.ticker.poll();
      vi.setSystemTime(woke + 60_000);
      await h.ticker.poll();
      expect(h.actions.run).toHaveBeenCalledTimes(1);

      vi.setSystemTime(woke + 120_000);
      await h.ticker.poll();
      expect(h.actions.run).toHaveBeenCalledTimes(2);
    });

    it('sees a sleep that fell into a poll that was still running', async () => {
      const h = harness();
      vi.setSystemTime(h.start + 120_000);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      h.dashboard.attentionCheck.mockImplementationOnce(async () => {
        await held;
        return { items: [], partialKinds: new Set<AttentionKind>() };
      });
      const first = h.ticker.poll();

      const woke = h.start + 120_000 + 40 * 60_000;
      vi.setSystemTime(woke);
      await h.ticker.poll();
      release();
      await first;
      h.actions.run.mockClear();

      vi.setSystemTime(woke + 60_000);
      await h.ticker.poll();
      expect(h.actions.run).not.toHaveBeenCalled();
    });
  });
});
