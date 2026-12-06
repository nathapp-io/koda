import { ValidationAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { OpenPullRequest } from '../git-broker/github-app-client';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import type { FleetPrReviewRecord } from './domain/fleet-pr-review.domain';
import { FleetPrReviewPass } from './fleet-pr-review.pass';
import { ReviewDispatchLimiter } from './review-dispatch-limiter';
import { ReviewHeadDispatcher } from './review-head-dispatcher';

/**
 * US-003: a review attempt that loses to an already-running review returns its dispatch slot, and the budget
 * is counted over the configurable window (`prReviewDispatchWindowMs`, five minutes by default) instead of a
 * hardcoded minute. Without the release, a webhook burst that collides with a running review spends the
 * instance-wide budget for every repo and the next run retries the same head.
 *
 * The three seams are covered here: the limiter's `release()`, the dispatcher's conflict-only release, and
 * the pass handing the release to the dispatcher (driven through `FleetPrReviewPass.run`).
 */

const T0 = new Date('2026-12-04T10:00:00.000Z');
const WINDOW_MS = 300_000;

const at = (ms: number): Date => new Date(T0.getTime() + ms);

const buildLimiter = (over: { maxDispatch?: number; windowMs?: number } = {}): ReviewDispatchLimiter =>
  new ReviewDispatchLimiter(
    testFleetConfig({
      prReviewMaxDispatch: over.maxDispatch ?? 3,
      prReviewDispatchWindowMs: over.windowMs ?? WINDOW_MS,
    }),
  );

describe('ReviewDispatchLimiter.release', () => {
  it('AC-1: releasing a recorded attempt gives its slot back', () => {
    const limiter = buildLimiter({ maxDispatch: 3 });

    expect(limiter.record(T0)).toBe(true);
    expect(limiter.remaining(T0)).toBe(2);

    limiter.release();

    expect(limiter.remaining(T0)).toBe(3);
  });

  it('AC-2: releasing with no recorded attempt leaves the whole budget', () => {
    const limiter = buildLimiter({ maxDispatch: 3 });

    limiter.release();

    expect(limiter.remaining(T0)).toBe(3);
  });

  it('releases one slot per call, in the order the attempts were made', () => {
    const limiter = buildLimiter({ maxDispatch: 2 });
    limiter.record(T0);

    limiter.release();
    limiter.release();

    expect(limiter.remaining(T0)).toBe(2);
  });

  it('frees a slot for a caller that would have been refused', () => {
    const limiter = buildLimiter({ maxDispatch: 1 });
    expect(limiter.record(T0)).toBe(true);
    expect(limiter.record(T0)).toBe(false);

    limiter.release();

    expect(limiter.record(T0)).toBe(true);
  });
});

describe('ReviewDispatchLimiter window', () => {
  it('AC-3: counts two attempts inside the configured five-minute window', () => {
    const limiter = buildLimiter({ maxDispatch: 2 });
    limiter.record(T0);
    limiter.record(T0);

    expect(limiter.record(at(299_999))).toBe(false);
    expect(limiter.remaining(at(299_999))).toBe(0);
  });

  it('AC-4: an attempt exactly the window old no longer counts', () => {
    const limiter = buildLimiter({ maxDispatch: 2 });
    limiter.record(T0);
    limiter.record(T0);
    // The boundary: one millisecond earlier the window is still full …
    expect(limiter.record(at(299_999))).toBe(false);

    expect(limiter.record(at(300_000))).toBe(true);
    expect(limiter.remaining(at(300_000))).toBe(1);
  });

  it('reads the window from the config rather than a fixed constant', () => {
    const limiter = buildLimiter({ maxDispatch: 2, windowMs: 120_000 });
    limiter.record(T0);
    limiter.record(T0);

    expect(limiter.remaining(at(60_001))).toBe(0);
    expect(limiter.remaining(at(120_000))).toBe(2);
  });
});

const ENABLED_AT = new Date('2026-11-01T00:00:00.000Z');
const UPDATED_AT = new Date('2026-11-02T00:00:00.000Z');
const CLAIM_STALE_MS = 300_000;

const repoRecord = (over: Partial<FleetRepoRecord> = {}): FleetRepoRecord => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main',
  githubInstallationId: 1n, createdById: 'creator', createdAt: ENABLED_AT,
  autoReview: true, autoReviewProfiles: ['native-ds'], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: 'u1', autoReviewEnabledByType: 'USER', autoReviewEnabledAt: ENABLED_AT,
  ...over,
});

const pullRequest = (number: number, headSha: string, owner = 'o'): OpenPullRequest => ({
  number, headSha, draft: false, headRepoFullName: `${owner}/n`, updatedAt: UPDATED_AT,
});

/** The claim the dispatcher writes per attempt, as the in-memory review repository stores it. */
interface ReviewsStub {
  rows: Map<string, FleetPrReviewRecord>;
  findHead: ReturnType<typeof vi.fn>;
  insertPending: ReturnType<typeof vi.fn>;
  markDispatched: ReturnType<typeof vi.fn>;
  markDispatchedIfPending: ReturnType<typeof vi.fn>;
  markFailed: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  removeStalePending: ReturnType<typeof vi.fn>;
}

function createReviews(): ReviewsStub {
  const rows = new Map<string, FleetPrReviewRecord>();
  let seq = 0;
  const find = (id: string): FleetPrReviewRecord | undefined => [...rows.values()].find((row) => row.id === id);

  return {
    rows,
    findHead: vi.fn(async (_repoId: string, prNumber: number, headSha: string) => rows.get(`${prNumber}:${headSha}`) ?? null),
    insertPending: vi.fn(async (repoId: string, prNumber: number, headSha: string) => {
      seq += 1;
      const row: FleetPrReviewRecord = {
        id: `row-${seq}`, repoId, prNumber, headSha, outcome: 'pending', jobId: null, followUpEventId: null,
        createdAt: T0, updatedAt: T0,
      };
      rows.set(`${prNumber}:${headSha}`, row);
      return row;
    }),
    markDispatched: vi.fn(async () => undefined),
    markDispatchedIfPending: vi.fn(async (id: string, jobId: string) => {
      const row = find(id);
      if (!row || row.outcome !== 'pending' || row.jobId !== null) return false;
      Object.assign(row, { outcome: 'dispatched', jobId });
      return true;
    }),
    markFailed: vi.fn(async (id: string, outcome: string) => {
      const row = find(id);
      if (row) Object.assign(row, { outcome });
    }),
    remove: vi.fn(async (id: string) => {
      for (const [key, row] of rows) if (row.id === id) rows.delete(key);
    }),
    removeStalePending: vi.fn(async () => false),
  };
}

interface DispatcherHarness {
  dispatcher: ReviewHeadDispatcher;
  reviews: ReviewsStub;
  jobs: { dispatch: ReturnType<typeof vi.fn>; findReviewJobIdBetween: ReturnType<typeof vi.fn> };
  releaseAttempt: ReturnType<typeof vi.fn>;
  run: (prs: readonly OpenPullRequest[], over?: { remaining?: number; reserveAttempt?: () => boolean }) => Promise<number>;
}

/** A dispatcher over an in-memory claim store; `errors` are thrown by the successive `jobs.dispatch` calls. */
function buildDispatcher(errors: readonly unknown[] = []): DispatcherHarness {
  const reviews = createReviews();
  const queue = [...errors];
  let seq = 0;
  const jobs = {
    dispatch: vi.fn(async () => {
      const error = queue.shift();
      if (error !== undefined) throw error;
      seq += 1;
      return { job: { id: `job-${seq}` } };
    }),
    findReviewJobIdBetween: vi.fn(async () => null),
  };
  const releaseAttempt = vi.fn((): void => undefined);
  const dispatcher = new ReviewHeadDispatcher(reviews as never, jobs as never);
  const run: DispatcherHarness['run'] = (prs, over = {}) =>
    dispatcher.dispatchRepo(repoRecord(), prs, {
      now: T0,
      claimStaleMs: CLAIM_STALE_MS,
      remaining: over.remaining ?? 10,
      reserveAttempt: over.reserveAttempt ?? (() => true),
      releaseAttempt,
    });

  return { dispatcher, reviews, jobs, releaseAttempt, run };
}

const conflict = (): ConflictAppException => new ConflictAppException({ activeJobId: 'running' }, 'fleet.jobs');
const dispatchedPr = (jobs: DispatcherHarness['jobs'], call: number): number => {
  const dto = jobs.dispatch.mock.calls[call][2] as { prNumber: number };
  return dto.prNumber;
};

describe('ReviewHeadDispatcher.dispatchRepo release', () => {
  it('AC-5: releases the attempt a fleet.jobs conflict spent', async () => {
    const h = buildDispatcher([conflict()]);

    expect(await h.run([pullRequest(3, 's3'), pullRequest(5, 's5')])).toBe(1);

    expect(h.releaseAttempt).toHaveBeenCalledTimes(1);
  });

  it('AC-6: a conflict does not hold a slot of the repo’s own allowance', async () => {
    const h = buildDispatcher([conflict()]);
    const reserveAttempt = vi.fn(() => true);

    await h.run([pullRequest(3, 's3'), pullRequest(5, 's5')], { remaining: 1, reserveAttempt });

    expect(h.jobs.dispatch).toHaveBeenCalledTimes(2);
    expect(dispatchedPr(h.jobs, 1)).toBe(5);
    expect(reserveAttempt).toHaveBeenCalledTimes(2);
  });

  it('AC-7: a dispatched attempt releases nothing', async () => {
    const h = buildDispatcher();

    expect(await h.run([pullRequest(3, 's3')])).toBe(1);

    expect(h.releaseAttempt).not.toHaveBeenCalled();
  });

  it('AC-8: a permanently refused dispatch releases nothing', async () => {
    const h = buildDispatcher([new ValidationAppException({ reason: 'profiles' }, 'fleet.dispatchInput')]);

    await h.run([pullRequest(3, 's3')]);

    expect(h.reviews.markFailed).toHaveBeenCalledWith('row-1', 'failed:profiles');
    expect(h.releaseAttempt).not.toHaveBeenCalled();
  });

  it('AC-15: still removes the conflicted attempt’s pending claim', async () => {
    const h = buildDispatcher([conflict()]);

    await h.run([pullRequest(3, 's3')]);

    expect(h.reviews.remove).toHaveBeenCalledWith('row-1');
    expect(h.reviews.rows.size).toBe(0);
  });
});

/** The instance timing the pass hands to the due listing. */
const SETTING = { trigger: 'interval' as const, intervalMinutes: 5 };
const ENABLER = { type: 'USER', id: 'u1' } as const;

interface PassHarness {
  pass: FleetPrReviewPass;
  jobs: { dispatch: ReturnType<typeof vi.fn>; findReviewJobIdBetween: ReturnType<typeof vi.fn> };
  reviews: ReviewsStub;
}

/**
 * The pass over two repos, wired with the real dispatcher and the real limiter: only the repo page, the forge
 * read and the job dispatch are stubs, so a release the pass does not make keeps the window spent.
 */
function buildPass(): PassHarness {
  const repoA = repoRecord({ id: 'ra', owner: 'a' });
  const repoB = repoRecord({ id: 'rb', owner: 'b' });
  const listed = [repoA, repoB];
  const reviews = createReviews();
  const jobs = {
    dispatch: vi.fn(async (
      _actorId: string,
      _projectId: string,
      dto: { repoId: string },
      opts?: { fence?: (jobId: string) => Promise<void> },
    ) => {
      // Repo A's review is already running: the active-job index refuses the second REVIEW for its head.
      if (dto.repoId === 'ra') throw conflict();
      // The real dispatch runs the claim fence inside its insert transaction; the stub runs it too.
      await opts?.fence?.('job-b');
      return { job: { id: 'job-b' } };
    }),
    findReviewJobIdBetween: vi.fn(async () => null),
  };
  const repos = {
    listDueAutoReviewRepos: vi.fn(async () => [...listed]),
    findAutoReviewRepo: vi.fn(async (id: string) => listed.find((row) => row.id === id) ?? null),
    markAutoReviewPolled: vi.fn(async () => undefined),
  };
  const github = {
    mintInstallationToken: vi.fn(async () => ({ token: 'tok-1', expiresAt: new Date(T0.getTime() + 3_600_000) })),
    listOpenPullRequests: vi.fn(async (_token: string, owner: string) =>
      owner === 'a' ? [pullRequest(3, 'sa', 'a')] : [pullRequest(9, 'sb', 'b')]),
  };
  const scheduler = { bind: vi.fn(), tryRun: vi.fn(async (_repoId: string, fn: () => Promise<unknown>) => fn()) };
  const limiter = buildLimiter({ maxDispatch: 1 });

  const pass = new FleetPrReviewPass(
    repos as never,
    { check: vi.fn(async () => ENABLER) } as never,
    github as never,
    new ReviewHeadDispatcher(reviews as never, jobs as never),
    testFleetConfig({ prReviewClaimStaleMs: CLAIM_STALE_MS }),
    { call: vi.fn() } as never,
    { listOpenMergeRequests: vi.fn() } as never,
    { get: vi.fn(async () => SETTING) } as never,
    scheduler as never,
    limiter,
    vi.fn(async () => undefined),
  );

  return { pass, jobs, reviews };
}

describe('FleetPrReviewPass review release', () => {
  it('AC-9: dispatches repo B in the same run after repo A loses its attempt to a running review', async () => {
    const h = buildPass();

    await h.pass.run(T0);

    const numbers = h.jobs.dispatch.mock.calls.map((call) => (call[2] as { prNumber: number }).prNumber);
    expect(numbers).toEqual([3, 9]);
    // Repo A's conflicted claim was removed: only repo B's head is settled as dispatched.
    expect(h.reviews.rows.size).toBe(1);
    expect(h.reviews.rows.get('9:sb')?.outcome).toBe('dispatched');
  });
});
