import { Logger } from '@nestjs/common';
import { ReviewRepoScheduler, type ReviewHint } from './review-repo-scheduler';

const H1: ReviewHint = { prNumber: 1, headSha: 'sha1' };
const H2: ReviewHint = { prNumber: 2, headSha: 'sha2' };
const H3: ReviewHint = { prNumber: 3, headSha: 'sha3' };

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A runner that holds its first call open until the test releases it, so a run is in progress. */
function heldRunner() {
  const release = deferred();
  let calls = 0;
  const runner = vi.fn(async (_repoId: string, _hint: ReviewHint) => {
    calls += 1;
    if (calls === 1) await release.promise;
  });
  return { runner, release };
}

describe('ReviewRepoScheduler', () => {
  let scheduler: ReviewRepoScheduler;

  beforeEach(() => {
    scheduler = new ReviewRepoScheduler();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('AC-1: tryRun answers false while a run for the same repo is in progress', async () => {
    const release = deferred();
    const running = scheduler.tryRun('r1', () => release.promise);
    const skipped = vi.fn(async () => undefined);

    await expect(scheduler.tryRun('r1', skipped)).resolves.toBe(false);
    expect(skipped).not.toHaveBeenCalled();

    release.resolve();
    await expect(running).resolves.toBeUndefined();
  });

  it('AC-1: tryRun runs another repo while the first one is in progress', async () => {
    const release = deferred();
    const running = scheduler.tryRun('r1', () => release.promise);
    const other = vi.fn(async () => 'ran');

    await expect(scheduler.tryRun('r2', other)).resolves.toBe('ran');
    expect(other).toHaveBeenCalledTimes(1);

    release.resolve();
    await expect(running).resolves.toBeUndefined();
  });

  it('AC-1: a repo whose run ended can be taken again', async () => {
    await expect(scheduler.tryRun('r1', async () => 'first')).resolves.toBe('first');

    await expect(scheduler.tryRun('r1', async () => 'second')).resolves.toBe('second');
  });

  it('AC-2: request with no run in progress calls the bound runner once with the repo and the hint', async () => {
    const runner = vi.fn(async () => undefined);
    scheduler.bind(runner);

    await expect(scheduler.request('r1', H1)).resolves.toBeUndefined();

    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith('r1', H1);
  });

  it('AC-2: request hands a null hint through as it is', async () => {
    const runner = vi.fn(async () => undefined);
    scheduler.bind(runner);

    await scheduler.request('r1', null);

    expect(runner).toHaveBeenCalledWith('r1', null);
  });

  it('AC-3: three requests during one run lead to one follow-up call with the last hint', async () => {
    const { runner, release } = heldRunner();
    scheduler.bind(runner);

    const first = scheduler.request('r1', H1);
    void scheduler.request('r1', H2);
    void scheduler.request('r1', H3);
    // Still one run in flight: the burst has only marked the repo as owing one more pass.
    expect(runner).toHaveBeenCalledTimes(1);

    release.resolve();
    await first;

    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1]).toEqual(['r1', H3]);
  });

  it('AC-3: a request that arrives after the run ended starts a fresh run of its own hint', async () => {
    const runner = vi.fn(async (_repoId: string, _hint: ReviewHint) => undefined);
    scheduler.bind(runner);

    await scheduler.request('r1', H1);
    await scheduler.request('r1', H2);

    // The first run ended with no follow-up owed, so this is a fresh run, not a coalesced one.
    expect(runner.mock.calls).toEqual([['r1', H1], ['r1', H2]]);
  });

  it('AC-4: a rejected background run resolves to the caller and warns with the repo id and error name', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    scheduler.bind(async () => {
      throw new TypeError('boom');
    });

    await expect(scheduler.request('r1', H1)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('r1');
    expect(message).toContain('TypeError');
  });

  it('AC-4: releases the repo after a rejected background run, so the next request runs', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const runner = vi.fn(async () => {
      throw new RangeError('boom');
    });
    scheduler.bind(runner);

    await scheduler.request('r1', H1);
    await scheduler.request('r1', H2);

    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('does nothing when no runner is bound yet', async () => {
    await expect(scheduler.request('r1', H1)).resolves.toBeUndefined();
  });

  it('answers a request made during a run only once that run has ended', async () => {
    const release = deferred();
    let settled = false;
    const running = scheduler.tryRun('r1', () => release.promise);

    const requested = scheduler.request('r1', H1).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    release.resolve();
    await running;
    await requested;

    expect(settled).toBe(true);
  });

  it('a request made during the follow-up run is coalesced into one more run', async () => {
    const secondCall = deferred();
    const release = deferred();
    let calls = 0;
    const runner = vi.fn(async (_repoId: string, _hint: ReviewHint) => {
      calls += 1;
      // The follow-up run (call 1) is held open, so the request below lands during it.
      if (calls === 1) {
        secondCall.resolve();
        await release.promise;
      }
    });
    scheduler.bind(runner);

    let first!: Promise<void>;
    const step = scheduler.tryRun('r1', async () => {
      first = scheduler.request('r1', H2);
      return 'stepped';
    });
    await secondCall.promise;
    expect(runner.mock.calls).toEqual([['r1', H2]]);

    const last = scheduler.request('r1', H3);
    release.resolve();

    // tryRun answers with its own result; the follow-ups finish afterwards, and the requests settle then.
    await expect(step).resolves.toBe('stepped');
    await Promise.all([first, last]);
    expect(runner.mock.calls).toEqual([['r1', H2], ['r1', H3]]);
  });
});
