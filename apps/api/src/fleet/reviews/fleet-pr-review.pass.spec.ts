import { Logger } from '@nestjs/common';
import { currentBookkeepingReason, noteAuditWrite } from '../../action-context/audit-coverage';
import type { BookkeepingReason } from '../../action-context/audit-coverage.reasons';
import { currentContext, type ActionContext } from '../../action-context/action-context';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { PrincipalRef } from '../../permissions/permissions.types';
import type { OpenPullRequest } from '../git-broker/github-app-client';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { EnablerGate } from './enabler-gate';
import { FleetPrReviewPass } from './fleet-pr-review.pass';
import type { DispatchRepoOptions } from './review-head-dispatcher';
import type { FleetReposService } from '../repos/fleet-repos.service';

const NOW = new Date('2026-11-14T10:00:00.000Z');
const CLAIM_STALE_MS = 300_000;
const ENABLER: PrincipalRef = { type: 'USER', id: 'u1' };
/** US-003: the instance timing the pass reads and hands to the due rule. */
const SETTING = { trigger: 'interval' as const, intervalMinutes: 5 };

const repoRecord = (over: Partial<FleetRepoRecord> = {}): FleetRepoRecord => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main',
  githubInstallationId: 9n, createdById: 'creator', createdAt: new Date('2026-11-01T00:00:00.000Z'),
  autoReview: true, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: 'u1', autoReviewEnabledByType: 'USER', autoReviewEnabledAt: new Date('2026-11-01T00:00:00.000Z'),
  ...over,
});

const PRS: readonly OpenPullRequest[] = [
  { number: 7, headSha: 'sha7', draft: false, headRepoFullName: 'o/n', updatedAt: new Date('2026-11-02T00:00:00.000Z') },
  { number: 8, headSha: 'sha8', draft: false, headRepoFullName: 'o/n', updatedAt: new Date('2026-11-03T00:00:00.000Z') },
];

/** A gate stand-in: every repo answers with the same principal, or null / a rejection. */
interface GateStub {
  check: (repo: FleetRepoRecord) => Promise<PrincipalRef | null>;
}

interface BuildOptions {
  repos?: readonly FleetRepoRecord[];
  gate?: GateStub;
  /** `prReviewMaxDispatch`, the shared limiter's budget; 10 unless a test needs another cap. */
  maxDispatch?: number;
  /** The call count `dispatchRepo` answers for each repo, in repo order; 1 unless stated. */
  dispatchCalls?: readonly number[];
  /**
   * Simulates a dispatcher run that makes this many dispatch attempts and then rejects (a post-dispatch
   * bookkeeping write fails), reserving each attempt through `reserveAttempt` as the real dispatcher does.
   */
  attemptsBeforeThrow?: number;
  /** US-003: the instance timing `FleetReviewSettingsService.get()` answers. */
  setting?: { trigger: 'interval' | 'instant'; intervalMinutes: number };
  /** US-003: the repo ids whose `markAutoReviewPolled` rejects. */
  stampFailsFor?: readonly string[];
  /** US-004: the repo ids whose run the scheduler reports as already in progress. */
  runningRepos?: readonly string[];
}

function build(options: BuildOptions = {}) {
  const listed = options.repos ?? [repoRecord()];
  const calls = [...(options.dispatchCalls ?? [])];
  const running = options.runningRepos ?? [];
  const gate = options.gate ?? { check: vi.fn(async () => ENABLER) };
  const contexts: (ActionContext | undefined)[] = [];
  /** The bookkeeping reason active at each stamp, so a test can pin that the stamp is marked as such. */
  const stampReasons: (BookkeepingReason | undefined)[] = [];
  const repoService = {
    listDueAutoReviewRepos: vi.fn(async (..._args: Parameters<FleetReposService['listDueAutoReviewRepos']>) => [...listed]),
    /** US-004: `runRepo`'s own read, so a follow-up run the scheduler owes can run inside these tests. */
    findAutoReviewRepo: vi.fn(async (repoId: string) => listed.find((row) => row.id === repoId) ?? null),
    markAutoReviewPolled: vi.fn(async (repoId: string, _at: Date) => {
      stampReasons.push(currentBookkeepingReason());
      if (options.stampFailsFor?.includes(repoId) === true) throw new Error('stamp boom');
      // The real write counts into the entry point's audit scope through the Prisma write guard. Counting it
      // here is what makes a pass that only stamped fail with UnauditedWriteError when the stamp is not
      // marked as bookkeeping (B5).
      noteAuditWrite('FleetRepo.update');
    }),
  };
  const settings = { get: vi.fn(async () => ({ ...SETTING, ...options.setting })) };
  const github = {
    mintInstallationToken: vi.fn(async () => ({ token: 'tok-1', expiresAt: new Date('2026-11-14T11:00:00.000Z') })),
    listOpenPullRequests: vi.fn(async () => [...PRS]),
  };
  const dispatcher = {
    dispatchRepo: vi.fn(async (
      _repo: FleetRepoRecord,
      _prs: readonly OpenPullRequest[],
      opts: DispatchRepoOptions,
    ) => {
      contexts.push(currentContext());
      // The real dispatcher reserves every attempt before making it, and stops when the budget refuses.
      if (options.attemptsBeforeThrow !== undefined && contexts.length === 1) {
        for (let attempt = 0; attempt < options.attemptsBeforeThrow; attempt += 1) opts.reserveAttempt();
        throw new Error('bookkeeping boom');
      }
      const wanted = calls.shift() ?? 1;
      let made = 0;
      for (let attempt = 0; attempt < wanted; attempt += 1) {
        if (!opts.reserveAttempt()) break;
        made += 1;
      }
      return made;
    }),
  };
  const config = testFleetConfig({
    prReviewMaxDispatch: options.maxDispatch ?? 10,
    prReviewClaimStaleMs: CLAIM_STALE_MS,
  });
  // US-004: the shared rolling budget, as a counter: every admitted attempt leaves the next step less, and a
  // refused one is what the pass reports as "cut short" (F1).
  let spent = 0;
  const limiter = {
    remaining: vi.fn(() => Math.max(0, config.prReviewMaxDispatch - spent)),
    record: vi.fn(() => {
      if (spent >= config.prReviewMaxDispatch) return false;
      spent += 1;
      return true;
    }),
  };
  // US-004: the per-repo single flight; a repo already running answers false without running the step.
  const scheduler = {
    bind: vi.fn(),
    tryRun: vi.fn(async (repoId: string, fn: () => Promise<number>) =>
      (running.includes(repoId) ? false : await fn())),
  };
  const sleep = vi.fn(async () => undefined);
  const pass = new FleetPrReviewPass(
    repoService as never,
    gate as never,
    github as never,
    dispatcher as never,
    config,
    { call: vi.fn() } as never,
    { listOpenMergeRequests: vi.fn() } as never,
    settings as never,
    scheduler as never,
    limiter as never,
    sleep,
  );
  const repoSeenBy = (call: number) => dispatcher.dispatchRepo.mock.calls[call][0];
  const remainingSeenBy = (call: number) =>
    dispatcher.dispatchRepo.mock.calls[call][2].remaining;
  const optionsSeenBy = (call: number) => dispatcher.dispatchRepo.mock.calls[call][2];
  return {
    pass, repoService, settings, gate, github, dispatcher, config, scheduler, limiter, sleep, stampReasons,
    contextSeenBy: (call: number) => contexts[call],
    repoSeenBy, remainingSeenBy, optionsSeenBy,
  };
}

describe('FleetPrReviewPass.run', () => {
  it('AC-1: reads one page of 50 auto-review repos', async () => {
    const h = build();
    await h.pass.run(NOW);
    expect(h.repoService.listDueAutoReviewRepos).toHaveBeenCalledWith(NOW, SETTING, 50);
  });

  it("AC-2: mints an installation token with the repo's installation id and name", async () => {
    const h = build({ repos: [repoRecord({ id: 'r1', name: 'koda', githubInstallationId: 42n })] });
    await h.pass.run(NOW);
    expect(h.github.mintInstallationToken).toHaveBeenCalledWith(42n, 'koda');
  });

  it('AC-3: lists the open pull requests with the minted token, the owner and the name', async () => {
    const h = build({ repos: [repoRecord({ owner: 'nathapp', name: 'koda' })] });
    await h.pass.run(NOW);
    expect(h.github.listOpenPullRequests).toHaveBeenCalledWith('tok-1', 'nathapp', 'koda');
  });

  it('AC-4: runs the dispatcher with the repo, the listed PRs, the pass time, the claim window and the cap', async () => {
    const h = build();
    await h.pass.run(NOW);
    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledWith(repoRecord(), [...PRS], {
      now: NOW,
      claimStaleMs: CLAIM_STALE_MS,
      remaining: 10,
      reserveAttempt: expect.any(Function),
      releaseAttempt: expect.any(Function),
    });
  });

  it('AC-5: dispatches inside the pr-review component action context', async () => {
    const h = build();
    await h.pass.run(NOW);
    expect(h.contextSeenBy(0)?.actor).toEqual({ type: 'SYSTEM', id: 'pr-review' });
  });

  it('AC-6: dispatches on the stored enabler’s behalf', async () => {
    const h = build();
    await h.pass.run(NOW);
    expect(h.contextSeenBy(0)?.onBehalfOf).toEqual(ENABLER);
  });

  it('AC-7: carries the calls the first repo made into the second repo’s remaining cap', async () => {
    const h = build({
      repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
      dispatchCalls: [7, 2],
    });
    await h.pass.run(NOW);
    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(2);
    expect(h.remainingSeenBy(0)).toBe(10);
    expect(h.remainingSeenBy(1)).toBe(3);
  });

  it('AC-7: counts the attempts of a repo the dispatcher fails after dispatching, so the next repo gets what is left', async () => {
    const h = build({
      repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
      dispatchCalls: [2],
      attemptsBeforeThrow: 3,
    });

    await h.pass.run(NOW);

    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(2);
    expect(h.repoSeenBy(1).id).toBe('r2');
    expect(h.remainingSeenBy(1)).toBe(7);
  });

  it('AC-7: ends the pass when the failing repo already spent the whole cap', async () => {
    const h = build({
      repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
      attemptsBeforeThrow: 10,
    });

    await h.pass.run(NOW);

    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
    expect(h.gate.check).toHaveBeenCalledTimes(1);
  });

  it('AC-8: stops the pass once the cap is spent, without checking the next repo', async () => {
    const h = build({
      repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
      dispatchCalls: [10],
    });
    await h.pass.run(NOW);
    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
    expect(h.repoSeenBy(0).id).toBe('r1');
    expect(h.gate.check).toHaveBeenCalledTimes(1);
    expect(h.github.mintInstallationToken).toHaveBeenCalledTimes(1);
  });

  it('AC-9: mints no token for a repo the enabler gate turned off', async () => {
    const h = build({ gate: { check: vi.fn(async () => null) } });
    await h.pass.run(NOW);
    expect(h.gate.check).toHaveBeenCalledWith(repoRecord());
    expect(h.github.mintInstallationToken).not.toHaveBeenCalled();
    expect(h.github.listOpenPullRequests).not.toHaveBeenCalled();
    expect(h.dispatcher.dispatchRepo).not.toHaveBeenCalled();
  });

  it('AC-10: a failing list of the first repo still dispatches the second', async () => {
    const h = build({
      repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
      dispatchCalls: [1, 1],
    });
    h.github.listOpenPullRequests.mockRejectedValueOnce(new Error('list boom'));
    await h.pass.run(NOW);
    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
    expect(h.repoSeenBy(0).id).toBe('r2');
  });

  it('AC-10: a failing mint of the first repo still dispatches the second', async () => {
    const h = build({
      repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
      dispatchCalls: [1, 1],
    });
    h.github.mintInstallationToken.mockRejectedValueOnce(new Error('mint boom'));
    await h.pass.run(NOW);
    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
    expect(h.repoSeenBy(0).id).toBe('r2');
  });

  it('AC-10: a failing automatic turn-off of the first repo still dispatches the second', async () => {
    // The real gate, so the turn-off it performs on a lost-access enabler is the failure the pass must survive.
    const gate = new EnablerGate(
      { findPrincipalAccess: vi.fn(async () => ({ exists: true, disabled: false })) } as never,
      { effectiveKeys: vi.fn(async (ref: PrincipalRef) => (ref.id === 'u2' ? new Set(['fleet.job.dispatch']) : new Set<string>())) } as never,
      {
        disableAutoReview: vi.fn(async (id: string) => {
          if (id === 'r1') throw new Error('turn-off boom');
          return true;
        }),
      } as never,
    );
    const h = build({
      repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2', autoReviewEnabledById: 'u2' })],
      gate,
    });
    await h.pass.run(NOW);
    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
    expect(h.repoSeenBy(0).id).toBe('r2');
  });

  it.each<[string, (h: ReturnType<typeof build>) => void, string]>([
    ['mint', (h) => h.github.mintInstallationToken.mockRejectedValue(new TypeError('mint boom')), 'TypeError'],
    ['list', (h) => h.github.listOpenPullRequests.mockRejectedValue(new RangeError('list boom')), 'RangeError'],
    ['enabler check', (h) => vi.mocked(h.gate.check).mockRejectedValue(new Error('check boom')), 'Error'],
  ])('AC-11: warns with the repo id and the error name when %s fails', async (_name, arrange, errorName) => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    const h = build();
    arrange(h);
    await h.pass.run(NOW);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('r1');
    expect(message).toContain(errorName);
  });

  it('AC-11: warns with the repo id and the error name when the automatic turn-off fails', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    const gate = new EnablerGate(
      { findPrincipalAccess: vi.fn(async () => ({ exists: true, disabled: false })) } as never,
      { effectiveKeys: vi.fn(async () => new Set<string>()) } as never,
      { disableAutoReview: vi.fn(async () => { throw new SyntaxError('turn-off boom'); }) } as never,
    );
    const h = build({ gate });
    await h.pass.run(NOW);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('r1');
    expect(message).toContain('SyntaxError');
  });

  it('AC-12: a rejecting enabler check for the first repo still dispatches the second', async () => {
    const h = build({
      repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
      gate: {
        check: vi.fn(async (repo: FleetRepoRecord) => {
          if (repo.id === 'r1') throw new Error('check boom');
          return ENABLER;
        }),
      },
    });
    await h.pass.run(NOW);
    expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
    expect(h.repoSeenBy(0).id).toBe('r2');
  });

  it('does not poll past the first page of 50 repos and warns about the full page', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    const page = Array.from({ length: 50 }, (_unused, index) => repoRecord({ id: `r${index + 1}` }));
    const h = build({ repos: page, gate: { check: vi.fn(async () => null) } });

    await h.pass.run(NOW);

    expect(h.repoService.listDueAutoReviewRepos).toHaveBeenCalledWith(NOW, SETTING, 50);
    expect(h.gate.check).toHaveBeenCalledTimes(50);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('50');
  });

  it('leaves no action context behind once the pass has resolved', async () => {
    const h = build();
    await h.pass.run(NOW);
    expect(currentContext()).toBeUndefined();
  });

  /** US-003: the pass reads the instance timing and stamps each repo it finished. */
  describe('US-003 due-first polling', () => {
    it('US-003 AC-6: hands the value FleetReviewSettingsService.get() answers to the due listing', async () => {
      const answered = { trigger: 'instant' as const, intervalMinutes: 42 };
      const h = build();
      h.settings.get.mockResolvedValueOnce(answered);

      await h.pass.run(NOW);

      expect(h.settings.get).toHaveBeenCalledTimes(1);
      expect(h.repoService.listDueAutoReviewRepos).toHaveBeenCalledTimes(1);
      // The very object the setting read answered, not a copy of the fields the pass happens to use.
      expect(h.repoService.listDueAutoReviewRepos.mock.calls[0][1]).toBe(answered);
      expect(h.repoService.listDueAutoReviewRepos.mock.calls[0][0]).toBe(NOW);
      expect(h.repoService.listDueAutoReviewRepos.mock.calls[0][2]).toBe(50);
    });

    it.each<[string, (h: ReturnType<typeof build>) => void, string]>([
      ['the enabler gate', (h) => vi.mocked(h.gate.check).mockRejectedValue(new Error('check boom')), 'Error'],
      ['the PR listing', (h) => h.github.listOpenPullRequests.mockRejectedValue(new RangeError('list boom')), 'RangeError'],
      ['the dispatch', (h) => vi.mocked(h.dispatcher.dispatchRepo).mockRejectedValue(new SyntaxError('dispatch boom')), 'SyntaxError'],
    ])('US-003 AC-7: stamps the repo and warns with its id when %s throws', async (_name, arrange, errorName) => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
      const h = build();
      arrange(h);

      await h.pass.run(NOW);

      expect(h.repoService.markAutoReviewPolled).toHaveBeenCalledWith('r1', NOW);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('r1');
      expect(message).toContain(errorName);
    });

    it('US-003 AC-8: does not stamp a repo whose dispatch made as many attempts as its remaining', async () => {
      const h = build({ maxDispatch: 3, dispatchCalls: [3] });

      await h.pass.run(NOW);

      expect(h.remainingSeenBy(0)).toBe(3);
      expect(h.repoService.markAutoReviewPolled).not.toHaveBeenCalled();
    });

    it('US-003 AC-8: does not stamp a repo whose step started with nothing remaining', async () => {
      const h = build({ maxDispatch: 0 });

      await h.pass.run(NOW);

      expect(h.gate.check).not.toHaveBeenCalled();
      expect(h.repoService.markAutoReviewPolled).not.toHaveBeenCalled();
    });

    it('US-003 AC-8: stamps a repo whose dispatch made fewer attempts than its remaining', async () => {
      const h = build({ repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })], dispatchCalls: [2, 1] });

      await h.pass.run(NOW);

      expect(h.repoService.markAutoReviewPolled).toHaveBeenCalledWith('r1', NOW);
      expect(h.repoService.markAutoReviewPolled).toHaveBeenCalledWith('r2', NOW);
    });

    it('US-003 AC-9: a failed stamp warns with the repo id and the pass runs the next repo', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
      const h = build({
        repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
        dispatchCalls: [1, 1],
        stampFailsFor: ['r1'],
      });

      await h.pass.run(NOW);

      expect(h.repoService.markAutoReviewPolled).toHaveBeenNthCalledWith(1, 'r1', NOW);
      expect(h.repoService.markAutoReviewPolled).toHaveBeenNthCalledWith(2, 'r2', NOW);
      expect(h.gate.check).toHaveBeenCalledTimes(2);
      expect(h.repoSeenBy(1).id).toBe('r2');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('r1');
    });

    it('US-003 AC-11: passes prReviewClaimStaleMs to the dispatcher as claimStaleMs', async () => {
      const h = build();

      await h.pass.run(NOW);

      expect(h.optionsSeenBy(0)).toMatchObject({ claimStaleMs: CLAIM_STALE_MS });
      expect(h.optionsSeenBy(0)).not.toHaveProperty('pollMs');
    });

    /**
     * B5: the stamp is a counted domain write (`FleetRepo.update`). A pass that stamped and dispatched
     * nothing recorded no audit entry, so it rejected with UnauditedWriteError in throw mode and logged an
     * audit violation in production. The write is bookkeeping, marked with its own reason.
     */
    it('B5: a quiet pass that only stamps settles under the real audit guard', async () => {
      const h = build({ gate: { check: vi.fn(async () => null) } });

      // The pass runs in the writer's audit scope, which rejects a pass that wrote and recorded nothing.
      await expect(h.pass.run(NOW)).resolves.toBeUndefined();
      expect(h.gate.check).toHaveBeenCalledTimes(1);
      expect(h.dispatcher.dispatchRepo).not.toHaveBeenCalled();
      expect(h.repoService.markAutoReviewPolled).toHaveBeenCalledWith('r1', NOW);
      // The stamp runs as that bookkeeping reason, which is what keeps it out of the scope's tally.
      expect(h.stampReasons).toEqual(['fleet.pr-review-poll-stamp']);
    });

    /**
     * B7: the stamp belongs to the run that made it. `tryRun` awaits the follow-up runs a delivery asked
     * for before it answers, and a follow-up `runRepo` stamps a newer pass time; stamping the poller's older
     * `now` afterwards moved the repo's polling state backwards.
     */
    it('B7: writes the poller’s stamp inside its own run, before a follow-up run a delivery asked for', async () => {
      const h = build();
      // The real scheduler drains the follow-ups a request made during the run: `runRepo` runs before
      // `tryRun` answers, exactly as ReviewRepoScheduler.tryRun does.
      h.scheduler.tryRun.mockImplementation(async (repoId: string, fn: () => Promise<number>) => {
        const outcome = await fn();
        await h.pass.runRepo(repoId, { prNumber: 7, headSha: 'sha7' });
        return outcome;
      });

      await h.pass.run(NOW);

      const stamps = h.repoService.markAutoReviewPolled.mock.calls;
      const stampOrders = h.repoService.markAutoReviewPolled.mock.invocationCallOrder;
      const followUpStart = h.repoService.findAutoReviewRepo.mock.invocationCallOrder[0];
      expect(stamps).toHaveLength(2);
      expect(stamps[0][1]).toBe(NOW);
      // The poller's stamp precedes the follow-up run; the follow-up's own stamp is the last write, so the
      // stored time is the newer one and not the poller's older pass time.
      expect(stampOrders[0]).toBeLessThan(followUpStart);
      expect(stampOrders[1]).toBeGreaterThan(followUpStart);
    });
  });

  /** US-004: the budget is the process's rolling one and each repo runs through the single flight. */
  describe('US-004 shared limiter and scheduler', () => {
    it('AC-7: passes the shared limiter’s remaining to the dispatcher', async () => {
      const h = build();
      h.limiter.remaining.mockReturnValue(4);

      await h.pass.run(NOW);

      expect(h.limiter.remaining).toHaveBeenCalledWith(NOW);
      expect(h.remainingSeenBy(0)).toBe(4);
    });

    it('AC-7: hands the second repo what the first repo’s attempts left of the budget', async () => {
      const h = build({
        repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
        dispatchCalls: [4, 1],
      });

      await h.pass.run(NOW);

      expect(h.remainingSeenBy(0)).toBe(10);
      expect(h.remainingSeenBy(1)).toBe(6);
    });

    it('AC-8: records one attempt with the shared limiter for each attempt the dispatcher reports', async () => {
      const h = build({ dispatchCalls: [3] });

      await h.pass.run(NOW);

      expect(h.limiter.record).toHaveBeenCalledTimes(3);
      expect(h.limiter.record).toHaveBeenCalledWith(expect.any(Date));
    });

    it('AC-8: records the attempts of a run that fails before answering a count', async () => {
      const h = build({ attemptsBeforeThrow: 2 });

      await h.pass.run(NOW);

      expect(h.limiter.record).toHaveBeenCalledTimes(2);
    });

    it('AC-9: runs each due repo through the scheduler’s single flight', async () => {
      const h = build({ repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })] });

      await h.pass.run(NOW);

      expect(h.scheduler.tryRun).toHaveBeenCalledTimes(2);
      expect(h.scheduler.tryRun.mock.calls.map(([repoId]) => repoId)).toEqual(['r1', 'r2']);
      expect(h.scheduler.tryRun.mock.calls[0][1]).toBeInstanceOf(Function);
    });

    it('AC-9: does not dispatch or stamp a repo the scheduler reports as already running', async () => {
      const h = build({
        repos: [repoRecord({ id: 'r1' }), repoRecord({ id: 'r2', owner: 'o2' })],
        runningRepos: ['r1'],
        dispatchCalls: [1],
      });

      await h.pass.run(NOW);

      expect(h.dispatcher.dispatchRepo).toHaveBeenCalledTimes(1);
      expect(h.repoSeenBy(0).id).toBe('r2');
      // The skipped repo's step never ran, and a repo another run is working stays due.
      expect(h.gate.check).toHaveBeenCalledTimes(1);
      expect(h.repoService.markAutoReviewPolled).toHaveBeenCalledTimes(1);
      expect(h.repoService.markAutoReviewPolled).toHaveBeenCalledWith('r2', NOW);
    });
  });
});
