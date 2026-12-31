import type { VcsPrStatus } from '../../vcs/types';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { CiRerunRow, ICiRunRepository } from './ci-run.domain';
import { CiRerunService, type PreparedCiRerun } from './ci-rerun.service';
import { CiRunsModule } from './ci-runs.module';
import type { CiRunFacts } from './github-ci-runs.client';

const INSTALLATION_ID = 77n;
const READ_TOKEN = 'read-token';
const RERUN_TOKEN = 'rerun-token';
const EXPIRES_AT = new Date('2027-03-02T13:00:00.000Z');

/** The stored row every case starts from: a timed-out run of an open pull request, claimable. */
const row = (over: Partial<CiRerunRow> = {}): CiRerunRow => ({
  id: 'row-1',
  projectId: 'project-1',
  owner: 'acme',
  name: 'web',
  githubInstallationId: INSTALLATION_ID,
  ciRerun: true,
  runId: '1001',
  workflow: 'CI',
  prNumber: 12,
  headSha: 'abc123',
  url: 'https://github.com/acme/web/actions/runs/1001',
  timedOutJobs: ['test'],
  blockedBy: null,
  attempt: 1,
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
});

describe('CiRunsModule', () => {
  it('provides and exports CiRerunService', () => {
    const providers = (Reflect.getMetadata('providers', CiRunsModule) as unknown[] | undefined) ?? [];
    const exports = (Reflect.getMetadata('exports', CiRunsModule) as unknown[] | undefined) ?? [];

    expect(providers).toContain(CiRerunService);
    expect(exports).toEqual([CiRerunService]);
  });
});
