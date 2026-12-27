import { Logger } from '@nestjs/common';
import { currentContext } from '../../action-context/action-context';
import { MissionTicker } from './mission.ticker';

const NOW = new Date('2026-12-28T00:00:00Z');
const running = { id: 'm1', state: 'RUNNING', createdByType: 'USER', createdById: 'u1' };
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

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

  it('five failures in a row, a minute apart, stop the mission', async () => {
    const h = harness();
    h.engine.advance.mockRejectedValue(new Error('boom'));
    for (let i = 0; i < 4; i += 1) {
      await h.ticker.tick(at(i * 60));
      await h.ticker.tick(at(i * 60 + 5));
      await h.ticker.tick(at(i * 60 + 59));
    }
    expect(h.engine.advance).toHaveBeenCalledTimes(4);
    expect(h.engine.stopFailedMission).not.toHaveBeenCalled();
    await h.ticker.tick(at(240));
    expect(h.engine.stopFailedMission).toHaveBeenCalledWith('m1', 'boom', at(240));
  });

  it('a pass that only waits keeps the count, a pass that works clears it', async () => {
    const h = harness();
    let minute = 0;
    const step = () => h.ticker.tick(at((minute += 1) * 60));
    const fail = async () => { h.engine.advance.mockRejectedValueOnce(new Error('boom')); await step(); };
    for (let i = 0; i < 4; i += 1) await fail();
    h.engine.advance.mockResolvedValueOnce('waiting');
    await step();
    await fail();
    expect(h.engine.stopFailedMission).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 4; i += 1) await fail();
    await step();
    await fail();
    expect(h.engine.stopFailedMission).toHaveBeenCalledTimes(1);
  });

  it('logs a failing stopped mission once and tries it every ten minutes', async () => {
    const h = harness();
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    // The suite's setup may already hold a spy here, with the calls of earlier tests.
    logged.mockClear();
    h.repo.listAdvanceable.mockResolvedValue([{ ...running, state: 'STOPPED' }]);
    h.engine.advance.mockRejectedValue(new Error('boom'));
    for (let seconds = 0; seconds < 3600; seconds += 60) await h.ticker.tick(at(seconds));
    expect(h.engine.advance).toHaveBeenCalledTimes(6);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(h.engine.stopFailedMission).not.toHaveBeenCalled();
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
