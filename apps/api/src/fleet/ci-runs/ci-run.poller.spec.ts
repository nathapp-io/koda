import { Logger } from '@nestjs/common';
import type { IFleetConfig } from '../../config/fleet.config';
import { GithubRateLimitedException } from '../git-broker/github-rate-limit';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { ICiRunRepository, WatchedCiRepo } from './ci-run.domain';
import { UnreadableAnswerException } from './github-ci-runs.client';
import {
  CiRunPoller,
  OPEN_ROWS_MAX_PAGES,
  OPEN_ROWS_PAGE,
  WATCHED_REPO_MAX_PAGES,
  WATCHED_REPO_PAGE,
} from './ci-run.poller';

type PollerConfig = Pick<IFleetConfig, 'sweepEnabled' | 'ciPollSec'>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** One watched repository as the repository answers it. */
const watchedRepo = (id: string): WatchedCiRepo => ({
  id, projectId: 'p1', owner: 'acme', name: 'web', githubInstallationId: 7n,
  enabledAt: new Date(0), checkedAt: null,
});

/** One open row as the repository answers it. */
const openRow = (id: string) => ({
  id, repoId: 'r1', runId: id, workflow: 'CI', prNumber: 12, headSha: 'sha-12',
  url: `https://github.com/acme/web/actions/runs/${id}`, timedOutJobs: ['test'], blockedBy: null,
  endedAt: new Date(1_000), attempt: 1, status: 'completed', conclusion: 'cancelled',
  rerunRequestedAt: null, clearedAt: null, createdAt: new Date(0),
});

describe('CiRunPoller', () => {
  let repo: {
    listWatchedRepos: ReturnType<typeof vi.fn>;
    pruneCleared: ReturnType<typeof vi.fn>;
    findOpen: ReturnType<typeof vi.fn>;
    knownRunIds: ReturnType<typeof vi.fn>;
    lockWatchedRepo: ReturnType<typeof vi.fn>;
    insertMany: ReturnType<typeof vi.fn>;
    updateSeenMany: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    markChecked: ReturnType<typeof vi.fn>;
  };
  let github: { mintCiReadToken: ReturnType<typeof vi.fn>; listOpenPullRequests: ReturnType<typeof vi.fn> };
  let ciRuns: { listPullRequestRuns: ReturnType<typeof vi.fn>; getRun: ReturnType<typeof vi.fn> };
  let config: PollerConfig;
  let poller: CiRunPoller;

  const build = (over: Partial<PollerConfig> = {}): CiRunPoller => new CiRunPoller(
    repo as unknown as ICiRunRepository,
    github as never,
    ciRuns as never,
    { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) } as never,
    { ...config, ...over },
  );

  /** The warning lines of one pass. */
  const warningsOf = (warn: { mock: { calls: unknown[][] } }): string[] =>
    warn.mock.calls.map((call) => String(call[0]));

  beforeEach(() => {
    vi.useFakeTimers();
    repo = {
      listWatchedRepos: vi.fn(async (): Promise<WatchedCiRepo[]> => []),
      pruneCleared: vi.fn(async () => 0),
      findOpen: vi.fn(async () => []),
      knownRunIds: vi.fn(async () => []),
      lockWatchedRepo: vi.fn(async (repoId: string) => watchedRepo(repoId)),
      insertMany: vi.fn(async () => undefined),
      updateSeenMany: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
      markChecked: vi.fn(async () => undefined),
    };
    github = {
      mintCiReadToken: vi.fn(async () => ({ token: 'ghs_read', expiresAt: new Date(0) })),
      listOpenPullRequests: vi.fn(async () => []),
    };
    ciRuns = { listPullRequestRuns: vi.fn(async () => []), getRun: vi.fn(async () => null) };
    config = { sweepEnabled: true, ciPollSec: 7 };
    poller = build();
  });

  afterEach(() => {
    poller.onModuleDestroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('AC-10: polls once every ciPollSec seconds while sweepEnabled is true', async () => {
    const poll = vi.spyOn(poller, 'poll');
    poller.onModuleInit();

    await vi.advanceTimersByTimeAsync(6_999);
    expect(poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledWith(expect.any(Date));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('AC-11: starts no timer when sweepEnabled is false', async () => {
    poller = build({ sweepEnabled: false });
    const poll = vi.spyOn(poller, 'poll');

    poller.onModuleInit();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(poll).not.toHaveBeenCalled();
  });

  it('AC-12: a second tick during a running pass does not list the watched repositories again', async () => {
    const slow = deferred<WatchedCiRepo[]>();
    repo.listWatchedRepos.mockReturnValueOnce(slow.promise);

    const first = poller.poll(new Date());
    await poller.poll(new Date());
    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(1);

    slow.resolve([]);
    await first;
    await poller.poll(new Date());
    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(2);
  });

  it('onModuleDestroy clears the scheduled interval', async () => {
    const poll = vi.spyOn(poller, 'poll');
    poller.onModuleInit();
    poller.onModuleDestroy();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(poll).not.toHaveBeenCalled();
  });

  it('B9: warns at the watched-repository page budget and the next pass resumes after it', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let id = 0;
    // Every page is full: the fleet holds more watched repositories than one pass reads.
    repo.listWatchedRepos.mockImplementation(async () =>
      Array.from({ length: WATCHED_REPO_PAGE }, () => watchedRepo(`r${++id}`)));

    await poller.poll(new Date());

    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(WATCHED_REPO_MAX_PAGES);
    expect(repo.listWatchedRepos.mock.calls[0][0]).toEqual({ afterId: null, take: WATCHED_REPO_PAGE });
    expect(warningsOf(warn)).toContainEqual(expect.stringContaining(
      String(WATCHED_REPO_PAGE * WATCHED_REPO_MAX_PAGES),
    ));

    // The next pass carries on after the last repository the cut-short pass read: nothing is starved.
    repo.listWatchedRepos.mockClear();
    await poller.poll(new Date());
    expect(repo.listWatchedRepos.mock.calls[0][0].afterId)
      .toBe(`r${WATCHED_REPO_PAGE * WATCHED_REPO_MAX_PAGES}`);
  });

  it('B9: a walk that sees every watched repository starts the next pass from the beginning', async () => {
    repo.listWatchedRepos
      .mockImplementationOnce(async () => Array.from({ length: WATCHED_REPO_PAGE }, (_, i) => watchedRepo(`a${i}`)))
      .mockImplementationOnce(async () => [watchedRepo('b0')])
      .mockImplementation(async () => []);

    // A full page then a short one: the walk saw every watched repository, so it does not stop short.
    await poller.poll(new Date());
    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(2);
    expect(repo.listWatchedRepos.mock.calls[1][0].afterId).toBe(`a${WATCHED_REPO_PAGE - 1}`);

    repo.listWatchedRepos.mockClear();
    await poller.poll(new Date());
    expect(repo.listWatchedRepos.mock.calls[0][0].afterId).toBeNull();
  });

  it.each([4_999, 5_000])('D-1: commits observations and clears for %i open rows within the budget', async (count) => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warn.mockClear();
    repo.listWatchedRepos.mockResolvedValue([watchedRepo('r1')]);
    const rows = Array.from({ length: count }, (_, i) => openRow(`row-${i + 1}`));
    repo.findOpen.mockImplementation(async (_repoId: string, page: { after: { id: string } | null; take: number }) => {
      const start = page.after === null ? 0 : rows.findIndex((row) => row.id === page.after?.id) + 1;
      return rows.slice(start, start + page.take);
    });
    ciRuns.getRun.mockResolvedValue({ attempt: 2, status: 'completed', conclusion: 'success' });
    const now = new Date(2_000);

    await poller.poll(now);

    expect(repo.findOpen).toHaveBeenCalledTimes(OPEN_ROWS_MAX_PAGES);
    expect(ciRuns.getRun).toHaveBeenCalledTimes(count);
    expect(repo.lockWatchedRepo).toHaveBeenCalledWith('r1');
    expect(repo.insertMany).toHaveBeenCalledWith([]);
    expect(repo.updateSeenMany).toHaveBeenCalledWith(rows.map((row) => ({
      id: row.id, attempt: 2, status: 'completed', conclusion: 'success',
    })));
    expect(repo.clear).toHaveBeenCalledWith(rows.map((row) => row.id), now);
    expect(repo.markChecked).toHaveBeenCalledWith('r1', now);
    expect(warningsOf(warn)).toEqual([]);
  });

  it('D-1: warns and discards the pass for 5,001 open rows without following the overflow row', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    repo.listWatchedRepos.mockResolvedValue([watchedRepo('r1')]);
    warn.mockClear();
    const rows = Array.from({ length: 5_001 }, (_, i) => openRow(`row-${i + 1}`));
    repo.findOpen.mockImplementation(async (_repoId: string, page: { after: { id: string } | null; take: number }) => {
      const start = page.after === null ? 0 : rows.findIndex((row) => row.id === page.after?.id) + 1;
      return rows.slice(start, start + page.take);
    });

    await poller.poll(new Date());

    expect(repo.findOpen).toHaveBeenCalledTimes(OPEN_ROWS_MAX_PAGES);
    expect(warningsOf(warn)).toContainEqual(expect.stringContaining(
      String(OPEN_ROWS_PAGE * OPEN_ROWS_MAX_PAGES),
    ));
    expect(repo.findOpen).toHaveBeenLastCalledWith('r1', {
      after: { endedAt: rows[4_799].endedAt, id: rows[4_799].id }, take: OPEN_ROWS_PAGE + 1,
    });
    expect(ciRuns.getRun.mock.calls.some((call) => call[3] === 'row-5001')).toBe(false);
    // The pass is discarded: nothing is written and freshness is not advanced on a partial read.
    expect(repo.lockWatchedRepo).not.toHaveBeenCalled();
    expect(repo.insertMany).not.toHaveBeenCalled();
    expect(repo.updateSeenMany).not.toHaveBeenCalled();
    expect(repo.clear).not.toHaveBeenCalled();
    expect(repo.markChecked).not.toHaveBeenCalled();
  });

  describe('one run that cannot be read', () => {
    const run = (runId: string) => ({
      runId, workflow: 'CI', headSha: 'sha-12', attempt: 1, status: 'completed', conclusion: 'cancelled',
      url: `https://github.com/acme/web/actions/runs/${runId}`, updatedAt: new Date(1_000),
      headRepoFullName: 'acme/web', prNumbers: [12],
    });
    let listJobs: ReturnType<typeof vi.fn>;
    let listJobNotes: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      repo.listWatchedRepos.mockResolvedValue([watchedRepo('r1')]);
      github.listOpenPullRequests.mockResolvedValue([
        { number: 12, headSha: 'sha-12', draft: false, headRepoFullName: 'acme/web', updatedAt: new Date(0) },
      ]);
      ciRuns.listPullRequestRuns.mockResolvedValue([run('1'), run('2')]);
      listJobs = vi.fn(async () => []);
      listJobNotes = vi.fn(async () => []);
      Object.assign(ciRuns, { listJobs, listJobNotes });
    });

    it('is left out, and the other runs of the repository are stored', async () => {
      listJobs.mockImplementation(async (_token, _owner, _name, runId) => {
        if (runId === '1') throw new UnreadableAnswerException();
        return [];
      });

      await poller.poll(new Date(2_000));

      expect(repo.insertMany).toHaveBeenCalledWith([expect.objectContaining({ runId: '2' })]);
      expect(repo.markChecked).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['an outage', new RepoCheckException('provider_unreachable')],
      ['a server error of GitHub', new RepoCheckException('provider_error')],
      ['a missing permission', new RepoCheckException('app_permissions_insufficient')],
      ['a rate limit', new GithubRateLimitedException()],
    ])('%s still ends the read of the repository, and it is not marked as checked', async (_what, error) => {
      listJobs.mockRejectedValue(error);

      await poller.poll(new Date(2_000));

      expect(repo.insertMany).not.toHaveBeenCalled();
      expect(repo.markChecked).not.toHaveBeenCalled();
    });

    it('reads the notes of at most five cancelled jobs at once, and keeps the order of the jobs', async () => {
      let open = 0;
      let most = 0;
      ciRuns.listPullRequestRuns.mockResolvedValue([run('1')]);
      listJobs.mockResolvedValue(Array.from({ length: 12 }, (_, i) => ({
        id: String(i), name: `job-${i}`, conclusion: 'cancelled', startedAt: null, completedAt: null,
      })));
      listJobNotes.mockImplementation(async () => {
        open += 1;
        most = Math.max(most, open);
        await Promise.resolve();
        open -= 1;
        return ['The job has exceeded the maximum execution time of 10m0s'];
      });

      await poller.poll(new Date(2_000));

      expect(listJobNotes).toHaveBeenCalledTimes(12);
      expect(most).toBe(5);
      expect(repo.insertMany.mock.calls[0][0][0].timedOutJobs).toEqual(Array.from({ length: 12 }, (_, i) => `job-${i}`));
    });
  });
});
