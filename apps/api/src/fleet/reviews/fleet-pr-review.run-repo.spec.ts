import { Logger } from '@nestjs/common';
import { currentContext, type ActionContext } from '../../action-context/action-context';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { PrincipalRef } from '../../permissions/permissions.types';
import type { OpenPullRequest } from '../git-broker/github-app-client';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { FleetPrReviewPass } from './fleet-pr-review.pass';
import { REVIEW_SLEEP_MS, ReviewDispatchLimiter } from './review-dispatch-limiter';
import type { ReviewHint } from './review-repo-scheduler';

const CLAIM_STALE_MS = 300_000;
const NOW = new Date('2026-11-14T10:00:00.000Z');
const ENABLER: PrincipalRef = { type: 'USER', id: 'u1' };
const HINT: ReviewHint = { prNumber: 7, headSha: 'abc' };
const SETTING = { trigger: 'interval' as const, intervalMinutes: 5 };

const repoRecord = (over: Partial<FleetRepoRecord> = {}): FleetRepoRecord => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main',
  githubInstallationId: 9n, createdById: 'creator', createdAt: new Date('2026-11-01T00:00:00.000Z'),
  autoReview: true, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: 'u1', autoReviewEnabledByType: 'USER', autoReviewEnabledAt: new Date('2026-11-01T00:00:00.000Z'),
  ...over,
});

const pr = (number: number, headSha: string): OpenPullRequest => ({
  number, headSha, draft: false, headRepoFullName: 'o/n', updatedAt: new Date('2026-11-02T00:00:00.000Z'),
});

/** The PR 7 head the hint names, as the second listing answers it. */
const MATCHING = [pr(7, 'abc')];
/** A listing that does not (yet) carry the hint's head. */
const STALE = [pr(7, 'older'), pr(8, 'sha8')];

interface BuildOptions {
  /** What `findAutoReviewRepo` answers; the repo itself unless stated. */
  found?: FleetRepoRecord | null;
  repo?: Partial<FleetRepoRecord>;
  /** The PR lists the successive list calls answer; one matching list unless stated. */
  listings?: readonly (readonly OpenPullRequest[])[];
  /** What the enabler gate answers. */
  gate?: () => Promise<PrincipalRef | null>;
  /** How many dispatch attempts the dispatcher tries to make. */
  attempts?: number;
  /** `prReviewMaxDispatch`, the shared limiter's budget; 10 unless a test needs another cap. */
  maxDispatch?: number;
  /** F1: answer every repo it is asked about, so two runs of different repos can be started at once. */
  anyRepo?: boolean;
  /** F1: use the real limiter (with this budget) instead of the stub, so its arithmetic decides. */
  realBudget?: number;
}

function build(options: BuildOptions = {}) {
  const repo = repoRecord(options.repo);
  const listings = [...(options.listings ?? [MATCHING])];
  const contexts: (ActionContext | undefined)[] = [];
  const admitted: string[] = [];
  const repos = {
    findAutoReviewRepo: vi.fn(async (id: string) =>
      (options.anyRepo === true ? repoRecord({ id }) : options.found === undefined ? repo : options.found)),
    listDueAutoReviewRepos: vi.fn(async () => [repo]),
    markAutoReviewPolled: vi.fn(async () => undefined),
  };
  const gate = { check: vi.fn(options.gate ?? (async () => ENABLER)) };
  const github = {
    mintInstallationToken: vi.fn(async () => ({ token: 'tok-1', expiresAt: new Date('2026-11-14T11:00:00.000Z') })),
    listOpenPullRequests: vi.fn(async () => [...(listings.shift() ?? MATCHING)]),
  };
  const budget = options.realBudget ?? options.maxDispatch ?? 10;
  // The stub limiter mirrors the real one: an attempt is admitted only while the window has room.
  let spent = 0;
  const limiter = options.realBudget === undefined
    ? {
      remaining: vi.fn(() => Math.max(0, budget - spent)),
      record: vi.fn(() => {
        if (spent >= budget) return false;
        spent += 1;
        return true;
      }),
    }
    : new ReviewDispatchLimiter(testFleetConfig({ prReviewMaxDispatch: budget }));
  const dispatcher = {
    dispatchRepo: vi.fn(async (
      repoId: FleetRepoRecord,
      _prs: readonly OpenPullRequest[],
      opts: { reserveAttempt: () => boolean },
    ) => {
      contexts.push(currentContext());
      const wanted = options.attempts ?? 1;
      let made = 0;
      for (let attempt = 0; attempt < wanted; attempt += 1) {
        // The real dispatcher reserves each attempt before making it, and stops when the budget refuses.
        if (!opts.reserveAttempt()) break;
        made += 1;
        admitted.push(repoId.id);
      }
      return made;
    }),
  };
  const scheduler = { bind: vi.fn(), tryRun: vi.fn(async (_repoId: string, fn: () => Promise<unknown>) => fn()) };
  const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => undefined);
  const pass = new FleetPrReviewPass(
    repos as never,
    gate as never,
    github as never,
    dispatcher as never,
    testFleetConfig({ prReviewMaxDispatch: budget, prReviewClaimStaleMs: CLAIM_STALE_MS }),
    { call: vi.fn() } as never,
    { listOpenMergeRequests: vi.fn() } as never,
    { get: vi.fn(async () => SETTING) } as never,
    scheduler as never,
    limiter as never,
    sleep,
  );
  return {
    pass, repo, repos, gate, github, dispatcher, limiter, scheduler, sleep, admitted,
    contextSeenBy: (call: number) => contexts[call],
    prsSeenBy: (call: number) => dispatcher.dispatchRepo.mock.calls[call][1],
  };
}

describe('FleetPrReviewPass.runRepo', () => {
  it('AC-10: stamps the repo when the first listing carries the hinted head', async () => {
    const h = build();

    await h.pass.runRepo('r1', HINT);

    expect(h.repos.findAutoReviewRepo).toHaveBeenCalledWith('r1');
    expect(h.repos.markAutoReviewPolled).toHaveBeenCalledWith('r1', expect.any(Date));
    expect(h.github.listOpenPullRequests).toHaveBeenCalledTimes(1);
    expect(h.sleep).not.toHaveBeenCalled();
  });

  it('AC-10: dispatches the first listing the poller would have dispatched', async () => {
    const h = build();

    await h.pass.runRepo('r1', HINT);

    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledWith(h.repo, MATCHING, expect.objectContaining({
      claimStaleMs: CLAIM_STALE_MS,
      remaining: 10,
      reserveAttempt: expect.any(Function),
    }));
  });

  it('AC-11: sleeps 10 s and re-lists once when the first listing lacks the hinted head', async () => {
    const h = build({ listings: [STALE, STALE] });

    await h.pass.runRepo('r1', HINT);

    expect(h.sleep).toHaveBeenCalledTimes(1);
    expect(h.sleep).toHaveBeenCalledWith(REVIEW_SLEEP_MS, expect.any(AbortSignal));
    expect(REVIEW_SLEEP_MS).toBe(10_000);
  });

  /**
   * US-009 (REVIEW-MEM-1) AC-12: the wait is bounded by the pass's own lifetime. The signal handed to the sleep is
   * the pass's, so shutting the module down ends a re-list still in flight instead of leaving it to time out.
   */
  it('AC-12: onModuleDestroy aborts the signal the injected sleep was given', async () => {
    const h = build({ listings: [STALE, MATCHING] });

    await h.pass.runRepo('r1', HINT);

    const signal = h.sleep.mock.calls[0][1] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);

    h.pass.onModuleDestroy();

    expect(signal.aborted).toBe(true);
  });

  it('AC-11: makes exactly two list calls when the second listing lacks the head too, and leaves the rest to the poller', async () => {
    const h = build({ listings: [STALE, STALE, MATCHING] });

    await h.pass.runRepo('r1', HINT);

    expect(h.github.listOpenPullRequests).toHaveBeenCalledTimes(2);
    // The second listing is what gets dispatched: the skips and claims still decide, not the hint.
    expect(h.prsSeenBy(0)).toEqual(STALE);
    expect(h.repos.markAutoReviewPolled).toHaveBeenCalledWith('r1', expect.any(Date));
  });

  it('AC-12: dispatches the second listing when it carries the hinted head', async () => {
    const h = build({ listings: [STALE, MATCHING] });

    await h.pass.runRepo('r1', HINT);

    expect(h.github.listOpenPullRequests).toHaveBeenCalledTimes(2);
    expect(h.prsSeenBy(0)).toEqual(MATCHING);
  });

  it('AC-12: re-lists only for the hinted PR number and head SHA, not for either alone', async () => {
    const sameNumberOtherHead = build({ listings: [[pr(7, 'other')], MATCHING] });
    await sameNumberOtherHead.pass.runRepo('r1', HINT);
    expect(sameNumberOtherHead.github.listOpenPullRequests).toHaveBeenCalledTimes(2);

    const sameHeadOtherNumber = build({ listings: [[pr(9, 'abc')], MATCHING] });
    await sameHeadOtherNumber.pass.runRepo('r1', HINT);
    expect(sameHeadOtherNumber.github.listOpenPullRequests).toHaveBeenCalledTimes(2);
  });

  it('AC-13: lists nothing for a repo whose auto-review is off', async () => {
    const h = build({ found: repoRecord({ autoReview: false }) });

    await h.pass.runRepo('r1', HINT);

    expect(h.github.listOpenPullRequests).not.toHaveBeenCalled();
    expect(h.github.mintInstallationToken).not.toHaveBeenCalled();
    expect(h.dispatcher.dispatchRepo).not.toHaveBeenCalled();
    expect(h.repos.markAutoReviewPolled).not.toHaveBeenCalled();
  });

  it('AC-13: lists nothing for an unknown repo', async () => {
    const h = build({ found: null });

    await h.pass.runRepo('r1', HINT);

    expect(h.gate.check).not.toHaveBeenCalled();
    expect(h.github.listOpenPullRequests).not.toHaveBeenCalled();
    expect(h.repos.markAutoReviewPolled).not.toHaveBeenCalled();
  });

  it('AC-14: checks the enabler gate with the repo before listing', async () => {
    const h = build();

    await h.pass.runRepo('r1', HINT);

    expect(h.gate.check).toHaveBeenCalledWith(h.repo);
    const gateOrder = h.gate.check.mock.invocationCallOrder[0];
    const listOrder = h.github.listOpenPullRequests.mock.invocationCallOrder[0];
    expect(gateOrder).toBeLessThan(listOrder);
  });

  it('AC-14: lists nothing for a repo the gate turned off, and still stamps it', async () => {
    const h = build({ gate: async () => null });

    await h.pass.runRepo('r1', HINT);

    expect(h.github.listOpenPullRequests).not.toHaveBeenCalled();
    expect(h.dispatcher.dispatchRepo).not.toHaveBeenCalled();
    expect(h.repos.markAutoReviewPolled).toHaveBeenCalledWith('r1', expect.any(Date));
  });

  it('runs the step in the pr-review writer scope, on the stored enabler’s behalf', async () => {
    const h = build();

    await h.pass.runRepo('r1', HINT);

    expect(h.contextSeenBy(0)?.actor).toEqual({ type: 'SYSTEM', id: 'pr-review' });
    expect(h.contextSeenBy(0)?.onBehalfOf).toEqual(ENABLER);
    expect(currentContext()).toBeUndefined();
  });

  it('lists once, without sleeping, when the run has no hint', async () => {
    const h = build({ listings: [STALE, MATCHING] });

    await h.pass.runRepo('r1', null);

    expect(h.github.listOpenPullRequests).toHaveBeenCalledTimes(1);
    expect(h.sleep).not.toHaveBeenCalled();
    expect(h.prsSeenBy(0)).toEqual(STALE);
  });

  it('does no work, and does not stamp, when the shared budget is already spent', async () => {
    const h = build({ maxDispatch: 0 });

    await h.pass.runRepo('r1', HINT);

    expect(h.gate.check).not.toHaveBeenCalled();
    expect(h.github.listOpenPullRequests).not.toHaveBeenCalled();
    expect(h.repos.markAutoReviewPolled).not.toHaveBeenCalled();
  });

  it('does not stamp a run that made as many attempts as the remaining budget', async () => {
    const h = build({ maxDispatch: 3, attempts: 3 });

    await h.pass.runRepo('r1', HINT);

    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
    expect(h.repos.markAutoReviewPolled).not.toHaveBeenCalled();
  });

  it('records every dispatch attempt in the shared limiter', async () => {
    const h = build({ attempts: 2 });

    await h.pass.runRepo('r1', HINT);

    expect(h.limiter.record).toHaveBeenCalledTimes(2);
  });

  it('onModuleInit binds runRepo as the scheduler’s runner, without acquiring the scheduler itself', async () => {
    const h = build();
    h.pass.onModuleInit();

    expect(h.scheduler.bind).toHaveBeenCalledTimes(1);
    const runner = h.scheduler.bind.mock.calls[0][0] as (repoId: string, hint: ReviewHint) => Promise<void>;
    await runner('r1', HINT);

    expect(h.repos.findAutoReviewRepo).toHaveBeenCalledWith('r1');
    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
    expect(h.scheduler.tryRun).not.toHaveBeenCalled();
  });

  it('warns with the repo id and the error name when the step fails, and gives up', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    const h = build();
    h.github.listOpenPullRequests.mockRejectedValue(new RangeError('list boom'));

    await h.pass.runRepo('r1', HINT);

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('r1');
    expect(message).toContain('RangeError');
    // A per-repo failure is stamped like the poller's: the pass did reach the repo.
    expect(h.repos.markAutoReviewPolled).toHaveBeenCalledWith('r1', expect.any(Date));
  });

  /**
   * F1 (review round 1): the budget may not be a snapshot read at the start of a run. Two runs that read the
   * same `remaining` must not both dispatch: each attempt reserves capacity from the shared limiter at the
   * moment it is made, and a refused reservation ends the run.
   */
  describe('shared budget reservation (F1)', () => {
    it('F1: two concurrent runs of different repos cannot both spend the last dispatch slot', async () => {
      const h = build({ realBudget: 1, anyRepo: true });

      await Promise.all([h.pass.runRepo('r1', null), h.pass.runRepo('r2', null)]);

      // Both runs listed and reached the dispatcher; only one attempt got through the shared budget.
      expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(2);
      expect(h.admitted).toHaveLength(1);
      expect(h.limiter.remaining(new Date())).toBe(0);
    });

    it('F1: a budget of two admits one attempt from each of two concurrent runs', async () => {
      const h = build({ realBudget: 2, anyRepo: true });

      await Promise.all([h.pass.runRepo('r1', null), h.pass.runRepo('r2', null)]);

      expect(h.admitted).toHaveLength(2);
      expect(h.limiter.remaining(new Date())).toBe(0);
    });

    it('F1: a run stops at the shared budget mid-repo, and is not stamped', async () => {
      const h = build({
        realBudget: 1,
        attempts: 2,
        listings: [[pr(7, 'abc'), pr(8, 'sha8')]],
      });

      await h.pass.runRepo('r1', null);

      expect(h.admitted).toHaveLength(1);
      expect(h.repos.markAutoReviewPolled).not.toHaveBeenCalled();
    });

    it('F1: the poller’s pass reserves each attempt the same way', async () => {
      const h = build({ realBudget: 1, attempts: 2 });

      await h.pass.run(NOW);

      expect(h.admitted).toHaveLength(1);
    });
  });
});
