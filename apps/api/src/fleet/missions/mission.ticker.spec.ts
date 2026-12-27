import { currentContext } from '../../action-context/action-context';
import { MissionTicker } from './mission.ticker';

const NOW = new Date('2026-12-28T00:00:00Z');
const running = { id: 'm1', createdByType: 'USER', createdById: 'u1' };

function harness(sweepEnabled = true) {
  const repo = {
    listAdvanceable: vi.fn(async () => [running]),
    listUnapproved: vi.fn(async (): Promise<{ id: string }[]> => []),
    listOrphanedJobs: vi.fn(async (): Promise<object[]> => []),
  };
  const engine = {
    advance: vi.fn(async (): Promise<'done' | 'waiting'> => 'done'),
    stopFailedMission: vi.fn(async () => true),
    stopUnapproved: vi.fn(async () => undefined),
    cancelOrphanedJob: vi.fn(async () => undefined),
  };
  const ticker = new MissionTicker(repo as never, engine as never, { sweepEnabled, missionTickMs: 5000 });
  return { ticker, repo, engine };
}

describe('MissionTicker', () => {
  afterEach(() => vi.useRealTimers());

  it('advances each mission as the system, on behalf of its creator', async () => {
    const h = harness();
    let seen: unknown;
    h.engine.advance.mockImplementation(async () => { seen = currentContext(); return 'done'; });
    await h.ticker.tick(NOW);
    expect(h.engine.advance).toHaveBeenCalledWith('m1', NOW);
    expect(seen).toMatchObject({ actor: { type: 'SYSTEM', id: 'mission' }, onBehalfOf: { type: 'USER', id: 'u1' } });
  });

  it('five failures in a row stop the mission', async () => {
    const h = harness();
    h.engine.advance.mockRejectedValue(new Error('boom'));
    for (let i = 0; i < 4; i += 1) await h.ticker.tick(NOW);
    expect(h.engine.stopFailedMission).not.toHaveBeenCalled();
    await h.ticker.tick(NOW);
    expect(h.engine.stopFailedMission).toHaveBeenCalledWith('m1', 'boom', NOW);
  });

  it('a pass that only waits keeps the count, a pass that works clears it', async () => {
    const h = harness();
    const fail = () => h.engine.advance.mockRejectedValueOnce(new Error('boom'));
    for (let i = 0; i < 4; i += 1) { fail(); await h.ticker.tick(NOW); }
    h.engine.advance.mockResolvedValueOnce('waiting');
    await h.ticker.tick(NOW);
    fail();
    await h.ticker.tick(NOW);
    expect(h.engine.stopFailedMission).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 4; i += 1) { fail(); await h.ticker.tick(NOW); }
    await h.ticker.tick(NOW);
    fail();
    await h.ticker.tick(NOW);
    expect(h.engine.stopFailedMission).toHaveBeenCalledTimes(1);
  });

  it('stops unapproved missions and cancels orphaned jobs, one failure holding up no other', async () => {
    const h = harness();
    h.repo.listUnapproved.mockResolvedValue([{ id: 'm2' }, { id: 'm3' }]);
    h.repo.listOrphanedJobs.mockResolvedValue([{ id: 'j1' }, { id: 'j2' }]);
    h.engine.stopUnapproved.mockRejectedValueOnce(new Error('locked'));
    h.engine.cancelOrphanedJob.mockRejectedValueOnce(new Error('locked'));
    await h.ticker.tick(NOW);
    expect(h.engine.stopUnapproved).toHaveBeenCalledTimes(2);
    expect(h.engine.cancelOrphanedJob).toHaveBeenCalledTimes(2);
  });

  it('runs on its timer, one pass at a time', async () => {
    vi.useFakeTimers();
    const h = harness();
    let release: () => void = () => undefined;
    h.engine.advance.mockImplementation(() => new Promise((resolve) => { release = () => resolve('done'); }));
    h.ticker.onModuleInit();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.engine.advance).toHaveBeenCalledTimes(1);
    release();
    h.ticker.onModuleDestroy();
  });

  it('does not start with the sweep off', async () => {
    vi.useFakeTimers();
    const h = harness(false);
    h.ticker.onModuleInit();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.repo.listAdvanceable).not.toHaveBeenCalled();
  });
});
