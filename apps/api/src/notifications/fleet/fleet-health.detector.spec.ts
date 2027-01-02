import { FleetHealthDetector } from './fleet-health.detector';
import { currentContext, type ActionContext } from '../../action-context/action-context';
import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';

const T0 = new Date('2026-10-09T12:00:00.000Z').getTime();
const CFG = { sweepEnabled: false, runnerOfflineSec: 90, credentialExpiryWarnDays: 7 };
const caps = { nax: { version: '0.83.5', protocols: ['native'] }, sandbox: { available: true, probedAt: '2026-10-09T00:00:00.000Z' }, profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'] };

describe('FleetHealthDetector (S4a §2.4, D507, D515)', () => {
  const repo = {
    findRunners: vi.fn(async () => [{ id: 'rn1', name: 'wk-mac', enabled: true, lastSeenAt: new Date(T0 - 600_000), capabilities: caps }]),
    findOpen: vi.fn(async () => []),
    open: vi.fn(async () => 'al1'),
    close: vi.fn(async (): Promise<string[]> => []),
  };
  const notifications = { resolveBySource: vi.fn(async () => 1) };
  const outbox = { record: vi.fn(async () => undefined) };
  const heartbeats = { list: vi.fn(async (): Promise<unknown[]> => []) };
  const order: string[] = [];
  const tx = { run: vi.fn(async (fn: () => Promise<unknown>) => { order.push('tx:start'); const r = await fn(); order.push('tx:end'); return r; }) };
  let detector: FleetHealthDetector;

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
    detector = new FleetHealthDetector(repo as never, outbox as never, tx as never, CFG as never, mockAuditRecorder as never, notifications as never, heartbeats as never);
    order.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('boot grace: a runner silent since before the API booted is not reported in the first runnerOfflineSec', async () => {
    expect(await detector.detect(new Date(T0 + 30_000))).toEqual({ opened: 0, closed: 0 });
    expect(repo.open).not.toHaveBeenCalled();
    expect(await detector.detect(new Date(T0 + 91_000))).toEqual({ opened: 1, closed: 0 });
  });

  it('opens the alert and enqueues its event in one transaction, without a project', async () => {
    repo.open.mockImplementationOnce(async () => { order.push('open'); return 'al1'; });
    outbox.record.mockImplementationOnce(async () => { order.push('enqueue'); });
    await detector.detect(new Date(T0 + 120_000));
    expect(order).toEqual(['tx:start', 'open', 'enqueue', 'tx:end']);
    expect(outbox.record).toHaveBeenCalledWith({
      type: 'fleet_health_alert',
      payload: { alertId: 'al1', kind: 'runner_offline', runner: 'wk-mac', provider: null, expiresAt: null, heartbeat: null },
      metadata: { eventId: 'al1' },
    });
  });

  it('US-005: opens a heartbeat alert whose event carries the heartbeat name and state', async () => {
    heartbeats.list.mockResolvedValueOnce([{
      id: 'hb1', name: 'nightly-backup', tokenHash: 'hash', intervalSec: 3600, graceSec: 300,
      expectedFrom: new Date(T0 - 86_400_000), lastPingAt: null, lastPingOk: null,
      createdAt: new Date(T0 - 86_400_000), updatedAt: new Date(T0 - 86_400_000),
    }]);
    repo.findRunners.mockResolvedValueOnce([]);
    const now = new Date(T0 + 120_000);
    expect(await detector.detect(now)).toEqual({ opened: 1, closed: 0 });
    expect(repo.open).toHaveBeenCalledExactlyOnceWith('heartbeat_missed', 'hb1', now);
    expect(outbox.record).toHaveBeenCalledWith({
      type: 'fleet_health_alert',
      payload: { alertId: 'al1', kind: 'heartbeat_missed', runner: '', provider: null, expiresAt: null, heartbeat: { name: 'nightly-backup', state: 'late' } },
      metadata: { eventId: 'al1' },
    });
  });

  it('enqueues nothing when another detect already opened the episode', async () => {
    repo.open.mockResolvedValueOnce(null);
    expect(await detector.detect(new Date(T0 + 120_000))).toEqual({ opened: 0, closed: 0 });
    expect(outbox.record).not.toHaveBeenCalled();
  });

  it('closes alerts of a runner that came back', async () => {
    repo.findRunners.mockResolvedValueOnce([{ id: 'rn1', name: 'wk-mac', enabled: true, lastSeenAt: new Date(T0 + 119_000), capabilities: caps }]);
    repo.findOpen.mockResolvedValueOnce([{ id: 'al1', kind: 'runner_offline', subjectKey: 'rn1' }]);
    repo.close.mockResolvedValueOnce(['al1']);
    expect(await detector.detect(new Date(T0 + 120_000))).toEqual({ opened: 0, closed: 1 });
    expect(repo.close).toHaveBeenCalledWith(['al1'], new Date(T0 + 120_000));
  });

  it('AC-5: resolves a recovered runner alert with the detect timestamp', async () => {
    const now = new Date(T0 + 120_000);
    repo.findRunners.mockResolvedValueOnce([{ id: 'rn1', name: 'wk-mac', enabled: true, lastSeenAt: now, capabilities: caps }]);
    repo.findOpen.mockResolvedValueOnce([{ id: 'a1', kind: 'runner_offline', subjectKey: 'rn1' }]);
    repo.close.mockResolvedValueOnce(['a1']);
    await detector.detect(now);
    expect(notifications.resolveBySource).toHaveBeenCalledExactlyOnceWith('fleet_health_alert', ['a1'], now);
  });

  it('AC-6: does not resolve when no alert needs closing', async () => {
    // Positive control: this dependency is connected, not an unused mock that always sees no calls.
    const now = new Date(T0 + 120_000);
    repo.findRunners.mockResolvedValueOnce([{ id: 'rn1', name: 'wk-mac', enabled: true, lastSeenAt: now, capabilities: caps }]);
    repo.findOpen.mockResolvedValueOnce([{ id: 'a1', kind: 'runner_offline', subjectKey: 'rn1' }]);
    repo.close.mockResolvedValueOnce(['a1']);
    await detector.detect(now);
    expect(notifications.resolveBySource).toHaveBeenCalledTimes(1);
    notifications.resolveBySource.mockClear();
    repo.close.mockClear();
    await detector.detect(new Date(T0 + 30_000));
    expect(repo.close).not.toHaveBeenCalled();
    expect(notifications.resolveBySource).not.toHaveBeenCalled();
  });

  it('AC-11: does not resolve when another replica already closed the alert', async () => {
    const now = new Date(T0 + 120_000);
    repo.findRunners.mockResolvedValueOnce([{ id: 'rn1', name: 'wk-mac', enabled: true, lastSeenAt: now, capabilities: caps }]);
    repo.findOpen.mockResolvedValueOnce([{ id: 'a1', kind: 'runner_offline', subjectKey: 'rn1' }]);
    repo.close.mockResolvedValueOnce(['a1']);
    await detector.detect(now);
    expect(notifications.resolveBySource).toHaveBeenCalledTimes(1);
    notifications.resolveBySource.mockClear();
    repo.close.mockClear();
    repo.findRunners.mockResolvedValueOnce([{ id: 'rn1', name: 'wk-mac', enabled: true, lastSeenAt: now, capabilities: caps }]);
    repo.findOpen.mockResolvedValueOnce([{ id: 'a1', kind: 'runner_offline', subjectKey: 'rn1' }]);
    repo.close.mockResolvedValueOnce([]);
    expect(await detector.detect(now)).toEqual({ opened: 0, closed: 0 });
    expect(repo.close).toHaveBeenCalledExactlyOnceWith(['a1'], now);
    expect(notifications.resolveBySource).not.toHaveBeenCalled();
  });

  it('F1: resolves only the successful subset of a planned close batch', async () => {
    const now = new Date(T0 + 120_000);
    repo.findRunners.mockResolvedValueOnce([]);
    repo.findOpen.mockResolvedValueOnce([
      { id: 'lost', kind: 'runner_offline', subjectKey: 'rn-lost' },
      { id: 'won', kind: 'runner_offline', subjectKey: 'rn-won' },
    ]);
    repo.close.mockResolvedValueOnce(['won']);
    expect(await detector.detect(now)).toEqual({ opened: 0, closed: 1 });
    expect(repo.close).toHaveBeenCalledExactlyOnceWith(['lost', 'won'], now);
    expect(notifications.resolveBySource).toHaveBeenCalledExactlyOnceWith('fleet_health_alert', ['won'], now);
  });

  it('does not start a timer when the sweep is disabled', () => {
    const spy = vi.spyOn(global, 'setInterval');
    detector.onModuleInit();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('AC-12: a failing heartbeat read rejects detect and opens and closes nothing', async () => {
    // Positive control: the offline runner of the default fixture would open an alert in this run.
    heartbeats.list.mockRejectedValueOnce(new Error('heartbeats unreadable'));
    await expect(detector.detect(new Date(T0 + 120_000))).rejects.toThrow('heartbeats unreadable');
    expect(heartbeats.list).toHaveBeenCalledTimes(1);
    expect(repo.open).not.toHaveBeenCalled();
    expect(repo.close).not.toHaveBeenCalled();
    expect(outbox.record).not.toHaveBeenCalled();
  });

  /** Permissions P2 US-005: the interval callback is the background entry; the detect runs as `health`. */
  it('AC-7: the interval callback reads the runners as SYSTEM/health', async () => {
    const swept = new FleetHealthDetector(repo as never, outbox as never, tx as never, { ...CFG, sweepEnabled: true } as never, mockAuditRecorder as never, notifications as never, heartbeats as never);
    const seen: Array<ActionContext | undefined> = [];
    repo.findRunners.mockImplementationOnce(async () => {
      seen.push(currentContext());
      return [];
    });

    swept.onModuleInit();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      swept.onModuleDestroy();
    }

    expect(seen).toHaveLength(1);
    expect(seen[0]?.actor).toEqual({ type: 'SYSTEM', id: 'health' });
  });

  describe('after the host slept', () => {
    const daily = (over: Record<string, unknown> = {}) => ({
      id: 'hb1', name: 'nightly-backup', tokenHash: 'hash', intervalSec: 3600, graceSec: 300,
      expectedFrom: new Date(T0 - 86_400_000), lastPingAt: new Date(T0 - 1_000_000), lastPingOk: true,
      createdAt: new Date(T0 - 86_400_000), updatedAt: new Date(T0 - 86_400_000), ...over,
    });
    const timed = () => new FleetHealthDetector(
      repo as never, outbox as never, tx as never, { ...CFG, sweepEnabled: true } as never, mockAuditRecorder as never, notifications as never, heartbeats as never,
    );

    it('reports no runner as offline until it had time to sync again', async () => {
      repo.findRunners.mockImplementation(async () => [{ id: 'rn1', name: 'wk-mac', enabled: true, lastSeenAt: new Date(T0 + 110_000), capabilities: caps }]);
      const watched = timed();
      watched.onModuleInit();
      await vi.advanceTimersByTimeAsync(120_000);
      vi.setSystemTime(T0 + 120_000 + 1_800_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(repo.open).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(120_000);
      expect(repo.open).toHaveBeenCalledWith('runner_offline', 'rn1', expect.any(Date));
      watched.onModuleDestroy();
    });

    it('holds a heartbeat whose ping was lost in the first of two sleeps, with a moment awake between them', async () => {
      repo.findRunners.mockImplementation(async () => []);
      heartbeats.list.mockImplementation(async () => [daily({ intervalSec: 86_400, lastPingAt: new Date(T0 - 82_800_000) })]);
      const watched = timed();
      watched.onModuleInit();
      await vi.advanceTimersByTimeAsync(120_000);
      // The ping was expected one hour after T0. Asleep until two hours after it, awake ten minutes, asleep again.
      vi.setSystemTime(T0 + 7_200_000);
      await vi.advanceTimersByTimeAsync(600_000);
      vi.setSystemTime(T0 + 20_000_000);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(repo.open).not.toHaveBeenCalled();
      watched.onModuleDestroy();
    });

    it('holds a heartbeat whose ping was lost during the sleep although its grace ended after it', async () => {
      repo.findRunners.mockImplementation(async () => []);
      // Expected 2600 s after T0, late after 2900 s; the host wakes up between the two.
      heartbeats.list.mockImplementation(async () => [daily()]);
      const watched = timed();
      watched.onModuleInit();
      await vi.advanceTimersByTimeAsync(120_000);
      vi.setSystemTime(T0 + 2_700_000);
      await vi.advanceTimersByTimeAsync(900_000);
      expect(repo.open).not.toHaveBeenCalled();
      watched.onModuleDestroy();
    });

    it('gives only the slept time again when the host slept in the grace after the expected ping', async () => {
      repo.findRunners.mockImplementation(async () => []);
      // Expected 600 s after T0, late after 4200 s, asleep for 1200 s in between: a real miss is told at 5400 s.
      heartbeats.list.mockImplementation(async () => [daily({ intervalSec: 86_400, graceSec: 3600, lastPingAt: new Date(T0 - 85_800_000) })]);
      const watched = timed();
      watched.onModuleInit();
      await vi.advanceTimersByTimeAsync(1_200_000);
      vi.setSystemTime(T0 + 2_340_000);
      await vi.advanceTimersByTimeAsync(3_000_000);
      expect(repo.open).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(300_000);
      expect(repo.open).toHaveBeenCalledWith('heartbeat_missed', 'hb1', expect.any(Date));
      watched.onModuleDestroy();
    });

    it('holds a heartbeat that fell due during the sleep until its next ping is due', async () => {
      repo.findRunners.mockImplementation(async () => []);
      // Due 48 minutes after T0; the host sleeps from two minutes to two hours after it.
      heartbeats.list.mockImplementation(async () => [daily()]);
      const watched = timed();
      watched.onModuleInit();
      await vi.advanceTimersByTimeAsync(120_000);
      vi.setSystemTime(T0 + 7_200_000);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(repo.open).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(420_000);
      expect(repo.open).toHaveBeenCalledWith('heartbeat_missed', 'hb1', expect.any(Date));
      watched.onModuleDestroy();
    });
  });
});
