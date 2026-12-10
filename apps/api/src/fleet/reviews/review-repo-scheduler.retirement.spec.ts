import { ReviewRepoScheduler, type ReviewHint } from './review-repo-scheduler';

/** The hint the pass already in flight carries. */
const IN_FLIGHT: ReviewHint = { prNumber: 2, headSha: 'sha2' };
/** The hint of the request that arrives as that pass ends. */
const LATE: ReviewHint = { prNumber: 3, headSha: 'sha3' };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Drains the microtask queue the scheduler continues on, so every pass it started has run. */
const settleMicrotasks = async (): Promise<void> => {
  for (let step = 0; step < 60; step += 1) await Promise.resolve();
};

/**
 * How many microtasks a trailing request waits before it is issued, counted from the resolution of the pass
 * it follows. Retirement is only a few microtasks away, so the sweep covers every position of that window
 * instead of one calibrated number: a request that lands inside it must still run the repo.
 */
const MICROTASK_STEPS = [0, 1, 2, 3, 4, 5, 6, 7, 8];

describe('ReviewRepoScheduler: retirement of a finished repo', () => {
  /**
   * US-009 (REVIEW-BUG-5) AC-3: the scheduler retires a repo — dropping the entry a request is folded into —
   * as soon as its last follow-up pass ends. A request queued when that pass resolves must not be folded into
   * an entry nobody drains any more: it runs a pass of its own, with its own hint, wherever it lands.
   */
  describe('AC-3: a request queued as the last follow-up pass resolves', () => {
    const harness = (steps: number) => {
      const lastPass = deferred();
      const calls: ReviewHint[] = [];
      const scheduler = new ReviewRepoScheduler();
      const runner = vi.fn((_repoId: string, hint: ReviewHint) => {
        calls.push(hint);
        // The first pass the runner is asked for is the follow-up this test hooks; later ones answer at once.
        if (calls.length > 1) return Promise.resolve();
        const pass = lastPass.promise;
        void (async () => {
          await pass;
          for (let step = 0; step < steps; step += 1) await Promise.resolve();
          void scheduler.request('r1', LATE);
        })();
        return pass;
      });
      scheduler.bind(runner);
      return { scheduler, calls, release: () => lastPass.resolve() };
    };

    it.each(MICROTASK_STEPS)('starts one more pass for the repo, %i microtask steps after it', async (steps) => {
      const h = harness(steps);

      // The poller's step collects a request while it runs, so the pass it owes is the follow-up below.
      await h.scheduler.tryRun('r1', async () => {
        void h.scheduler.request('r1', IN_FLIGHT);
        return 'stepped';
      });
      expect(h.calls).toEqual([IN_FLIGHT]);

      h.release();
      await settleMicrotasks();

      // The follow-up pass, and the pass the late request asked for — with its own hint, not folded away.
      expect(h.calls).toEqual([IN_FLIGHT, LATE]);
    });
  });

  /**
   * AC-4 pins the same promise for the first pass of `tryRun`: the pass `fn` runs is the entry's first, so a
   * request queued as it resolves runs the repo once — folded into the pass `fn` owes, or as a fresh run once
   * the entry is gone.
   */
  describe('AC-4: a request queued as the first pass of tryRun resolves', () => {
    const harness = (steps: number) => {
      const firstPass = deferred();
      const calls: ReviewHint[] = [];
      const scheduler = new ReviewRepoScheduler();
      scheduler.bind(vi.fn((_repoId: string, hint: ReviewHint) => {
        calls.push(hint);
        return Promise.resolve();
      }));
      /** The poller's step: held open, with the trailing request hooked onto its resolution. */
      const step = (): Promise<void> => {
        const pass = firstPass.promise;
        void (async () => {
          await pass;
          for (let index = 0; index < steps; index += 1) await Promise.resolve();
          void scheduler.request('r1', LATE);
        })();
        return pass;
      };
      return { scheduler, calls, step, release: () => firstPass.resolve() };
    };

    it.each(MICROTASK_STEPS)('starts one more pass for the repo, %i microtask steps after it', async (steps) => {
      const h = harness(steps);

      const run = h.scheduler.tryRun('r1', h.step);
      h.release();
      await expect(run).resolves.toBeUndefined();
      await settleMicrotasks();

      // Exactly one pass, carrying the late request's hint: the request was not lost on the way out.
      expect(h.calls).toEqual([LATE]);
    });
  });

  /** AC-5: coalescing is preserved — a request during a pass owes one follow-up, never one per request. */
  it('AC-5: a request made while a pass is running leads to exactly one follow-up pass', async () => {
    const held = deferred();
    const calls: ReviewHint[] = [];
    const scheduler = new ReviewRepoScheduler();
    scheduler.bind(vi.fn((_repoId: string, hint: ReviewHint) => {
      calls.push(hint);
      return calls.length === 1 ? held.promise : Promise.resolve();
    }));

    const first = scheduler.request('r1', IN_FLIGHT);
    const during = scheduler.request('r1', LATE);
    held.resolve();
    await Promise.all([first, during]);
    await settleMicrotasks();

    expect(calls).toEqual([IN_FLIGHT, LATE]);
  });
});
