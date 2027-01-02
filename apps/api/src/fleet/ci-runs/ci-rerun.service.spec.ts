import type { VcsPrStatus } from '../../vcs/types';
import { GithubRateLimitedException } from '../git-broker/github-rate-limit';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { CiRerunOutcomeRow, CiRerunRow, ICiRunRepository } from './ci-run.domain';
import { CiRerunService, type PreparedCiRerun } from './ci-rerun.service';
import { CiRunsModule } from './ci-runs.module';
import type { CiRunFacts } from './github-ci-runs.client';

const INSTALLATION_ID = 77n;
const READ_TOKEN = 'read-token';
const RERUN_TOKEN = 'rerun-token';
const EXPIRES_AT = new Date('2027-03-02T13:00:00.000Z');
/** When the rerun of the row was started: the outcome read is measured from it. */
const STARTED = new Date('2027-03-02T12:00:00.000Z');
const secondsAfterStart = (seconds: number): Date => new Date(STARTED.getTime() + seconds * 1000);

/** The stored row every case starts from: a timed-out run of an open pull request, claimable. */
const row = (over: Partial<CiRerunRow> = {}): CiRerunRow => ({
  id: 'row-1',
  projectId: 'project-1',
  owner: 'acme',
  name: 'web',
  githubInstallationId: INSTALLATION_ID,
  ciRerun: true,
  ciRerunEnabledAt: new Date('2027-03-02T10:00:00.000Z'),
  projectDeleted: false,
  runId: '1001',
  workflow: 'CI',
  prNumber: 12,
  headSha: 'abc123',
  url: 'https://github.com/acme/web/actions/runs/1001',
  timedOutJobs: ['test'],
  blockedBy: null,
  attempt: 1,
  endedAt: new Date('2027-03-02T11:40:00.000Z'),
  rerunRequestedAt: null,
  clearedAt: null,
  ...over,
});

const pullRequest = (over: Partial<VcsPrStatus> = {}): VcsPrStatus => ({
  number: 12,
  state: 'open',
  draft: false,
  merged: false,
  mergedAt: null,
  mergedBy: null,
  mergeSha: null,
  url: 'https://github.com/acme/web/pull/12',
  title: 'Add CI',
  headSha: 'abc123',
  ...over,
});

const runFacts = (over: Partial<CiRunFacts> = {}): CiRunFacts => ({
  runId: '1001',
  workflow: 'CI',
  headSha: 'abc123',
  attempt: 1,
  status: 'completed',
  conclusion: 'cancelled',
  url: 'https://github.com/acme/web/actions/runs/1001',
  updatedAt: new Date('2027-03-02T11:40:00.000Z'),
  headRepoFullName: 'acme/web',
  prNumbers: [12],
  ...over,
});

/** US-009: one stored run as the outcome read answers it: followed, switch on, project alive. */
const outcomeRow = (over: Partial<CiRerunOutcomeRow> = {}): CiRerunOutcomeRow => ({
  attempt: 1,
  status: 'completed',
  conclusion: 'cancelled',
  clearedAt: null,
  ciRerun: true,
  ciCheckedAt: STARTED,
  projectDeleted: false,
  ...over,
});

const prepared = (over: Partial<PreparedCiRerun> = {}): PreparedCiRerun => ({
  id: 'row-1',
  projectId: 'project-1',
  subjectName: 'CI on #12',
  owner: 'acme',
  name: 'web',
  runId: '1001',
  prNumber: 12,
  repo: 'acme/web',
  url: 'https://github.com/acme/web/actions/runs/1001',
  jobs: ['test'],
  token: RERUN_TOKEN,
  ...over,
});

describe('CiRerunService', () => {
  let repo: {
    findRerunRow: ReturnType<typeof vi.fn>;
    lockRerunRow: ReturnType<typeof vi.fn>;
    markRerunRequested: ReturnType<typeof vi.fn>;
    findOutcomeRow: ReturnType<typeof vi.fn>;
  };
  let github: {
    mintCiReadToken: ReturnType<typeof vi.fn>;
    mintCiRerunToken: ReturnType<typeof vi.fn>;
    getPullRequest: ReturnType<typeof vi.fn>;
  };
  let ciRuns: { getRun: ReturnType<typeof vi.fn>; rerunFailedJobs: ReturnType<typeof vi.fn> };
  let service: CiRerunService;

  beforeEach(() => {
    repo = {
      findRerunRow: vi.fn(async () => row()),
      lockRerunRow: vi.fn(async () => row()),
      markRerunRequested: vi.fn(async () => undefined),
      findOutcomeRow: vi.fn(async () => outcomeRow()),
    };
    github = {
      mintCiReadToken: vi.fn(async () => ({ token: READ_TOKEN, expiresAt: EXPIRES_AT })),
      mintCiRerunToken: vi.fn(async () => ({ token: RERUN_TOKEN, expiresAt: EXPIRES_AT })),
      getPullRequest: vi.fn(async () => pullRequest()),
    };
    ciRuns = {
      getRun: vi.fn(async () => runFacts()),
      rerunFailedJobs: vi.fn(async () => true),
    };
    service = new CiRerunService(
      repo as unknown as ICiRunRepository,
      github as never,
      ciRuns as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a repository that was not read for a day ends the wait as superseded', async () => {
    repo.findOutcomeRow.mockResolvedValue(outcomeRow({ ciCheckedAt: secondsAfterStart(60) }));
    const day = 24 * 60 * 60;

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(60 + day))).resolves.toBeNull();
    await expect(service.outcome('row-1', STARTED, secondsAfterStart(60 + day + 3599))).resolves.toBeNull();
    await expect(service.outcome('row-1', STARTED, secondsAfterStart(60 + day + 3600))).resolves.toBe('superseded');
  });

  it('a rerun that passed while koda was down for more than a day is not given up before the poller read it', async () => {
    const day = 24 * 60 * 60;
    repo.findOutcomeRow.mockResolvedValueOnce(outcomeRow({ ciCheckedAt: secondsAfterStart(60) }));
    await expect(service.outcome('row-1', STARTED, secondsAfterStart(2 * day))).resolves.toBeNull();

    repo.findOutcomeRow.mockResolvedValueOnce(
      outcomeRow({ attempt: 2, conclusion: 'success', ciCheckedAt: secondsAfterStart(2 * day + 240) }),
    );
    await expect(service.outcome('row-1', STARTED, secondsAfterStart(2 * day + 300))).resolves.toBe('passed');
  });

  it('a second attempt that runs for more than a day is still followed while its repository is read', async () => {
    const day = 24 * 60 * 60;
    repo.findOutcomeRow.mockResolvedValue(outcomeRow({
      attempt: 2, status: 'in_progress', conclusion: null, ciCheckedAt: secondsAfterStart(2 * day),
    }));

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(2 * day + 60))).resolves.toBeNull();
  });

  it('send answers rate_limited when GitHub put the rerun off', async () => {
    ciRuns.rerunFailedJobs.mockRejectedValue(new GithubRateLimitedException());

    await expect(service.send(prepared())).resolves.toBe('rate_limited');
  });

  it('prepare rejects when the rerun token is rate limited, so nothing is claimed for it', async () => {
    github.mintCiRerunToken.mockRejectedValue(new GithubRateLimitedException());

    await expect(service.prepare('row-1')).rejects.toBeInstanceOf(GithubRateLimitedException);
  });

  it('AC-1: prepare answers the run id, the subject name, the repository and the minted token', async () => {
    await expect(service.prepare('row-1')).resolves.toEqual({
      id: 'row-1',
      projectId: 'project-1',
      subjectName: 'CI on #12',
      owner: 'acme',
      name: 'web',
      runId: '1001',
      prNumber: 12,
      repo: 'acme/web',
      url: 'https://github.com/acme/web/actions/runs/1001',
      jobs: ['test'],
      token: RERUN_TOKEN,
    });
    expect(repo.findRerunRow).toHaveBeenCalledWith('row-1');
    expect(github.mintCiReadToken).toHaveBeenCalledWith(INSTALLATION_ID, 'web');
    expect(github.getPullRequest).toHaveBeenCalledWith(READ_TOKEN, 'acme', 'web', 12);
    expect(ciRuns.getRun).toHaveBeenCalledWith(READ_TOKEN, 'acme', 'web', '1001');
    expect(github.mintCiRerunToken).toHaveBeenCalledWith(INSTALLATION_ID, 'web');
  });

  it('AC-2: prepare answers null without a call to GitHub for a row that has rerunRequestedAt', async () => {
    repo.findRerunRow.mockResolvedValueOnce(row({ rerunRequestedAt: new Date('2027-03-02T11:50:00.000Z') }));

    await expect(service.prepare('row-1')).resolves.toBeNull();
    expect(github.mintCiReadToken).not.toHaveBeenCalled();
    expect(github.getPullRequest).not.toHaveBeenCalled();
    expect(ciRuns.getRun).not.toHaveBeenCalled();
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
  });

  it('prepare answers null without a call to GitHub for a row that cannot be claimed', async () => {
    repo.findRerunRow.mockResolvedValueOnce(row({ blockedBy: 'failure' }));

    await expect(service.prepare('row-1')).resolves.toBeNull();
    expect(github.mintCiReadToken).not.toHaveBeenCalled();
  });

  it('prepare answers null without a call to GitHub when the row does not exist', async () => {
    repo.findRerunRow.mockResolvedValueOnce(null);

    await expect(service.prepare('missing')).resolves.toBeNull();
    expect(github.mintCiReadToken).not.toHaveBeenCalled();
  });

  it.each<[string, CiRunFacts | null]>([
    ['the run is gone', null],
    ['the run is at attempt 2', runFacts({ attempt: 2 })],
    ['the run is not completed', runFacts({ status: 'in_progress', conclusion: null })],
  ])('AC-3: prepare answers null when %s', async (_case, facts) => {
    ciRuns.getRun.mockResolvedValueOnce(facts);

    await expect(service.prepare('row-1')).resolves.toBeNull();
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
  });

  it.each<[string, VcsPrStatus | null]>([
    ['the pull request does not exist', null],
    ['the pull request is closed', pullRequest({ state: 'closed' })],
    ['the pull request has another head commit', pullRequest({ headSha: 'def456' })],
  ])('AC-4: prepare answers null when %s', async (_case, status) => {
    github.getPullRequest.mockResolvedValueOnce(status);

    await expect(service.prepare('row-1')).resolves.toBeNull();
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
  });

  it('B1: prepare answers null when the run belongs to a fork or to another pull request sharing the commit', async () => {
    for (const facts of [
      runFacts({ headRepoFullName: 'someone/web', prNumbers: [12] }),
      runFacts({ headRepoFullName: 'acme/web', prNumbers: [13] }),
      runFacts({ headRepoFullName: 'acme/web', prNumbers: [] }),
      runFacts({ headRepoFullName: null, prNumbers: [12] }),
    ]) {
      ciRuns.getRun.mockResolvedValueOnce(facts);
      await expect(service.prepare('row-1')).resolves.toBeNull();
    }
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
  });

  it('B3: prepare answers null for a run that ended before the repository was turned on again', async () => {
    repo.findRerunRow.mockResolvedValueOnce(row({ ciRerunEnabledAt: new Date('2027-03-02T11:50:00.000Z') }));

    await expect(service.prepare('row-1')).resolves.toBeNull();
    expect(github.mintCiReadToken).not.toHaveBeenCalled();
  });

  it('AC-5: prepare answers a null token when the rerun mint lacks the App permission', async () => {
    github.mintCiRerunToken.mockRejectedValueOnce(new RepoCheckException('app_permissions_insufficient'));

    await expect(service.prepare('row-1')).resolves.toEqual(prepared({ token: null }));
  });

  it('prepare passes on a mint rejection that is not the App permission', async () => {
    github.mintCiRerunToken.mockRejectedValueOnce(new RepoCheckException('provider_error'));

    await expect(service.prepare('row-1')).rejects.toMatchObject({ reason: 'provider_error' });
  });

  it('AC-6: prepare rejects when getRun rejects with provider_unreachable', async () => {
    ciRuns.getRun.mockRejectedValueOnce(new RepoCheckException('provider_unreachable'));

    await expect(service.prepare('row-1')).rejects.toMatchObject({ reason: 'provider_unreachable' });
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
  });

  it('AC-12: send calls rerunFailedJobs once and answers sent when it answers true', async () => {
    await expect(service.send(prepared())).resolves.toBe('sent');

    expect(ciRuns.rerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(ciRuns.rerunFailedJobs).toHaveBeenCalledWith(RERUN_TOKEN, 'acme', 'web', '1001');
    expect(ciRuns.getRun).not.toHaveBeenCalled();
    expect(github.mintCiRerunToken).not.toHaveBeenCalled();
    expect(repo.markRerunRequested).not.toHaveBeenCalled();
  });

  it('AC-13: send answers refused when rerunFailedJobs answers false', async () => {
    ciRuns.rerunFailedJobs.mockResolvedValueOnce(false);

    await expect(service.send(prepared())).resolves.toBe('refused');
    expect(ciRuns.rerunFailedJobs).toHaveBeenCalledTimes(1);
  });

  it('AC-14: send answers refused without a call of rerunFailedJobs when the token is null', async () => {
    await expect(service.send(prepared({ token: null }))).resolves.toBe('refused');

    expect(ciRuns.rerunFailedJobs).not.toHaveBeenCalled();
  });

  it('AC-15: send rejects when rerunFailedJobs rejects', async () => {
    ciRuns.rerunFailedJobs.mockRejectedValueOnce(new RepoCheckException('provider_unreachable'));

    await expect(service.send(prepared())).rejects.toMatchObject({ reason: 'provider_unreachable' });
  });

  it('claim locks the row, stores rerunRequestedAt and answers true when the row can be claimed', async () => {
    const now = new Date('2027-03-02T12:00:00.000Z');

    await expect(service.claim('row-1', now)).resolves.toBe(true);

    expect(repo.lockRerunRow).toHaveBeenCalledWith('row-1');
    expect(repo.markRerunRequested).toHaveBeenCalledWith('row-1', now);
  });

  it('claim writes nothing when the row cannot be claimed', async () => {
    const now = new Date('2027-03-02T12:00:00.000Z');
    repo.lockRerunRow.mockResolvedValueOnce(row({ ciRerun: false }));

    await expect(service.claim('row-1', now)).resolves.toBe(false);

    expect(repo.markRerunRequested).not.toHaveBeenCalled();
  });

  it('claim answers false and writes nothing when the row does not exist', async () => {
    repo.lockRerunRow.mockResolvedValueOnce(null);

    await expect(service.claim('missing', new Date('2027-03-02T12:00:00.000Z'))).resolves.toBe(false);

    expect(repo.markRerunRequested).not.toHaveBeenCalled();
  });

  it('AC-1: outcome answers passed for a cleared row at attempt 2, completed with success', async () => {
    repo.findOutcomeRow.mockResolvedValueOnce(
      outcomeRow({ attempt: 2, conclusion: 'success', clearedAt: new Date('2027-03-02T12:06:00.000Z') }),
    );

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(600))).resolves.toBe('passed');
    expect(repo.findOutcomeRow).toHaveBeenCalledWith('row-1');
    // The answer is the stored row's: not one call of GitHub decided it.
    expect(github.mintCiReadToken).not.toHaveBeenCalled();
    expect(ciRuns.getRun).not.toHaveBeenCalled();
  });

  it('AC-2: outcome answers failed_again for a cleared row at attempt 2, completed with failure', async () => {
    repo.findOutcomeRow.mockResolvedValueOnce(
      outcomeRow({ attempt: 2, conclusion: 'failure', clearedAt: new Date('2027-03-02T12:06:00.000Z') }),
    );

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(600))).resolves.toBe('failed_again');
  });

  it('F1: outcome answers failed_again for a cleared row at attempt 2, completed with no conclusion at all', async () => {
    repo.findOutcomeRow.mockResolvedValueOnce(
      outcomeRow({ attempt: 2, conclusion: null, clearedAt: new Date('2027-03-02T12:06:00.000Z') }),
    );

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(600))).resolves.toBe('failed_again');
  });

  it('AC-3: outcome answers failed_again for an open row at attempt 2, completed with cancelled', async () => {
    repo.findOutcomeRow.mockResolvedValueOnce(outcomeRow({ attempt: 2, conclusion: 'cancelled' }));

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(600))).resolves.toBe('failed_again');
  });

  it('AC-4: outcome answers superseded for a cleared row at attempt 2, completed with cancelled', async () => {
    repo.findOutcomeRow.mockResolvedValueOnce(
      outcomeRow({ attempt: 2, conclusion: 'cancelled', clearedAt: new Date('2027-03-02T12:06:00.000Z') }),
    );

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(600))).resolves.toBe('superseded');
  });

  it.each<[string, CiRerunOutcomeRow | null]>([
    ['the row was cleared at attempt 1', outcomeRow({ clearedAt: new Date('2027-03-02T12:06:00.000Z') })],
    ['the row does not exist', null],
    ['the repository switch is off', outcomeRow({ ciRerun: false, ciCheckedAt: null })],
    ['the project of the row is deleted', outcomeRow({ projectDeleted: true })],
  ])('AC-5: outcome answers superseded when %s', async (_case, stored) => {
    repo.findOutcomeRow.mockResolvedValueOnce(stored);

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(600))).resolves.toBe('superseded');
  });

  it('AC-7: outcome answers not_rerun at attempt 1 when the repository was looked at 300 seconds on', async () => {
    repo.findOutcomeRow.mockResolvedValueOnce(outcomeRow({ attempt: 1, ciCheckedAt: secondsAfterStart(300) }));

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(600))).resolves.toBe('not_rerun');
  });

  it.each<[string, CiRerunOutcomeRow]>([
    ['the repository was looked at 299 seconds on', outcomeRow({ ciCheckedAt: secondsAfterStart(299) })],
    ['the repository was never looked at', outcomeRow({ ciCheckedAt: null })],
    ['attempt 2 is still in_progress', outcomeRow({ attempt: 2, status: 'in_progress', conclusion: null })],
  ])('stays pending when %s', async (_case, stored) => {
    repo.findOutcomeRow.mockResolvedValueOnce(stored);

    await expect(service.outcome('row-1', STARTED, secondsAfterStart(600))).resolves.toBeNull();
  });
});

describe('CiRunsModule', () => {
  it('provides and exports CiRerunService', () => {
    const providers = (Reflect.getMetadata('providers', CiRunsModule) as unknown[] | undefined) ?? [];
    const exports = (Reflect.getMetadata('exports', CiRunsModule) as unknown[] | undefined) ?? [];

    expect(providers).toContain(CiRerunService);
    expect(exports).toEqual([CiRerunService]);
  });
});
