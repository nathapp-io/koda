import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { FleetPrReviewPass } from './fleet-pr-review.pass';
import { ReviewRepoScheduler, type ReviewHint } from './review-repo-scheduler';
import type { ReviewRepoRunner } from './review-repo-scheduler';
import type { Mock } from 'vitest';

const HINT: ReviewHint = { prNumber: 1, headSha: 'sha1' };
const NOW = new Date('2026-11-14T10:00:00.000Z');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

/** A promise's state without awaiting it for good. */
const stateOf = async (promise: Promise<unknown>): Promise<'pending' | 'settled'> => {
  let state: 'pending' | 'settled' = 'pending';
  void promise.then(() => {
    state = 'settled';
  });
  await flush();
  return state;
};

describe('ReviewRepoScheduler: stalled follow-up', () => {
  let scheduler: ReviewRepoScheduler;
  let followUp: ReturnType<typeof deferred>;
  let runner: Mock<ReviewRepoRunner>;

  beforeEach(() => {
    scheduler = new ReviewRepoScheduler();
    followUp = deferred();
    runner = vi.fn(async () => { await followUp.promise; });
    scheduler.bind(runner);
  });

  /** tryRun whose fn files a webhook request while it runs. */
  const startStalled = () => {
    let requested!: Promise<void>;
    const run = scheduler.tryRun('r1', async () => {
      requested = scheduler.request('r1', HINT);
      return 'result';
    });
    return { run, requested: () => requested };
  };

  it('AC-1: tryRun resolves with fn result although the follow-up never settles', async () => {
    const { run } = startStalled();
    await expect(run).resolves.toBe('result');
    followUp.resolve();
  });

  it('AC-2: the bound runner is called once with the repo and hint after fn settles', async () => {
    const { run } = startStalled();
    await run;
    await flush();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith('r1', HINT);
    followUp.resolve();
  });

  it('AC-3: a second tryRun answers false without calling fn2 while the follow-up runs', async () => {
    const { run } = startStalled();
    await run;
    await flush();
    const fn2 = vi.fn(async () => 'second');
    await expect(scheduler.tryRun('r1', fn2)).resolves.toBe(false);
    expect(fn2).not.toHaveBeenCalled();
    followUp.resolve();
  });

  it('AC-4: the request promise stays pending while the follow-up runs and resolves after it settles', async () => {
    const { run, requested } = startStalled();
    await run;
    expect(await stateOf(requested())).toBe('pending');
    followUp.resolve();
    await requested();
    expect(await stateOf(requested())).toBe('settled');
  });

  it('AC-5: after the follow-up settles, tryRun calls fn3', async () => {
    const { run, requested } = startStalled();
    await run;
    followUp.resolve();
    await requested();
    const fn3 = vi.fn(async () => 'third');
    await expect(scheduler.tryRun('r1', fn3)).resolves.toBe('third');
    expect(fn3).toHaveBeenCalledTimes(1);
  });
});

describe('FleetPrReviewPass.run with the real scheduler', () => {
  const repo = (id: string): FleetRepoRecord => ({
    id, projectId: 'p1', provider: 'github', owner: 'o', name: id, defaultBranch: 'main',
    githubInstallationId: 9n, createdById: 'c', createdAt: new Date('2026-11-01T00:00:00.000Z'),
    autoReview: true, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
    autoReviewEnabledById: 'u1', autoReviewEnabledByType: 'USER', autoReviewEnabledAt: new Date('2026-11-01T00:00:00.000Z'),
  });

  it('AC-6: runs B step before run resolves although A follow-up never settles', async () => {
    const scheduler = new ReviewRepoScheduler();
    const repos = [repo('A'), repo('B')];
    const stalled = deferred();
    const findCalls: string[] = [];
    const repoService = {
      listDueAutoReviewRepos: vi.fn(async () => repos),
      // The first read of A is the poller's step's own (via the list); the follow-up run reads here and hangs.
      findAutoReviewRepo: vi.fn(async (id: string) => {
        findCalls.push(id);
        await stalled.promise;
        return null;
      }),
      markAutoReviewPolled: vi.fn(async () => undefined),
    };
    const dispatched: string[] = [];
    const dispatcher = {
      dispatchRepo: vi.fn(async (r: FleetRepoRecord) => {
        dispatched.push(r.id);
        if (r.id === 'A') void scheduler.request('A', HINT);
        return 0;
      }),
    };
    const config = testFleetConfig({ prReviewMaxDispatch: 10, prReviewClaimStaleMs: 300_000 });
    const limiter = { remaining: vi.fn(() => 10), record: vi.fn(() => true), release: vi.fn() };
    const pass = new FleetPrReviewPass(
      repoService as never,
      { check: vi.fn(async () => ({ type: 'USER', id: 'u1' })) } as never,
      {
        mintInstallationToken: vi.fn(async () => ({ token: 't', expiresAt: NOW })),
        listOpenPullRequests: vi.fn(async () => []),
      } as never,
      dispatcher as never,
      config,
      { call: vi.fn() } as never,
      { listOpenMergeRequests: vi.fn() } as never,
      { get: vi.fn(async () => ({ trigger: 'interval', intervalMinutes: 5 })) } as never,
      scheduler,
      limiter as never,
      vi.fn(async () => undefined),
    );
    pass.onModuleInit();

    await pass.run(NOW);

    expect(dispatched).toEqual(['A', 'B']);
    expect(findCalls).toEqual(['A']);
    stalled.resolve();
  });
});
