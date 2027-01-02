import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FakeForge, startFakeForge } from '../../../test/helpers/fake-forge';
import { GithubRateLimitedException } from '../git-broker/github-rate-limit';
import { GithubCiRunsClient, UnreadableAnswerException } from './github-ci-runs.client';

const config = { httpTimeoutMs: 2000 };

const RUN = {
  id: 9001,
  name: 'CI',
  head_sha: 'abc123',
  run_attempt: 2,
  status: 'completed',
  conclusion: 'cancelled',
  html_url: 'https://github.com/acme/web/actions/runs/9001',
  updated_at: '2026-10-06T01:02:03Z',
  head_repository: { full_name: 'acme/web' },
  pull_requests: [{ number: 12 }],
};

const job = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  name: `job-${id}`,
  conclusion: 'success',
  started_at: '2026-10-06T01:00:00Z',
  completed_at: '2026-10-06T01:05:00Z',
  ...over,
});

describe('GithubCiRunsClient', () => {
  let forge: FakeForge;
  let client: GithubCiRunsClient;

  beforeAll(async () => {
    forge = await startFakeForge();
    // Trailing slash: the client strips it off the configured base address, as GitHubCiSecretsClient does.
    client = new GithubCiRunsClient(
      new FleetHttpClient(config as never),
      { githubApiUrl: `${forge.url}/` } as never,
    );
  });
  afterAll(() => forge.close());
  beforeEach(() => {
    forge.routes.clear();
    forge.requests.length = 0;
  });

  const queryOf = (index: number) => new URLSearchParams(forge.requests[index].query);

  it('AC-4: listPullRequestRuns requests the pull request runs of the commit and answers each run fact', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs', () => ({
      status: 200,
      body: {
        total_count: 2,
        workflow_runs: [
          RUN,
          {
            ...RUN,
            id: 9002,
            name: 'Deploy',
            head_sha: 'def456',
            run_attempt: 1,
            status: 'in_progress',
            conclusion: null,
            html_url: 'https://github.com/acme/web/actions/runs/9002',
            updated_at: '2026-10-06T03:04:05Z',
          },
        ],
      },
    }));

    const runs = await client.listPullRequestRuns('tok-read', 'acme', 'web', 'abc123');

    expect(runs).toEqual([
      {
        runId: '9001',
        workflow: 'CI',
        headSha: 'abc123',
        attempt: 2,
        status: 'completed',
        conclusion: 'cancelled',
        url: 'https://github.com/acme/web/actions/runs/9001',
        updatedAt: new Date('2026-10-06T01:02:03Z'),
        headRepoFullName: 'acme/web',
        prNumbers: [12],
      },
      {
        runId: '9002',
        workflow: 'Deploy',
        headSha: 'def456',
        attempt: 1,
        status: 'in_progress',
        conclusion: null,
        url: 'https://github.com/acme/web/actions/runs/9002',
        updatedAt: new Date('2026-10-06T03:04:05Z'),
        headRepoFullName: 'acme/web',
        prNumbers: [12],
      },
    ]);
    expect(forge.requests).toHaveLength(1);
    expect(forge.requests[0].method).toBe('GET');
    expect(forge.requests[0].path).toBe('/repos/acme/web/actions/runs');
    expect(forge.requests[0].headers.authorization).toBe('Bearer tok-read');
    expect(queryOf(0).get('head_sha')).toBe('abc123');
    expect(queryOf(0).get('event')).toBe('pull_request');
    expect(queryOf(0).get('per_page')).toBe('100');
  });

  it('AC-5: getRun answers null when GitHub answers 404', async () => {
    await expect(client.getRun('tok-read', 'acme', 'web', '4242')).resolves.toBeNull();
    expect(forge.requests).toHaveLength(1);
    expect(forge.requests[0].path).toBe('/repos/acme/web/actions/runs/4242');
  });

  it('getRun answers the run facts when GitHub answers 200', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs/4242', () => ({
      status: 200,
      body: { ...RUN, id: 4242, html_url: 'https://github.com/acme/web/actions/runs/4242' },
    }));

    await expect(client.getRun('tok-read', 'acme', 'web', '4242')).resolves.toEqual({
      runId: '4242',
      workflow: 'CI',
      headSha: 'abc123',
      attempt: 2,
      status: 'completed',
      conclusion: 'cancelled',
      url: 'https://github.com/acme/web/actions/runs/4242',
      updatedAt: new Date('2026-10-06T01:02:03Z'),
      headRepoFullName: 'acme/web',
      prNumbers: [12],
    });
  });

  it('answers the head repository and pull request association of each run, and nothing where GitHub names none', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs', () => ({
      status: 200,
      body: {
        workflow_runs: [
          // A fork's pull request run: its head repository is the fork, not this repository.
          { ...RUN, id: 9101, head_repository: { full_name: 'someone/web' }, pull_requests: [{ number: 13 }] },
          // A run GitHub associates with no pull request at all.
          { ...RUN, id: 9102, pull_requests: [] },
          // A run whose body carries neither field: nothing is guessed.
          { ...RUN, id: 9103, head_repository: undefined, pull_requests: undefined },
          // A malformed entry is dropped rather than read as a pull request.
          { ...RUN, id: 9104, pull_requests: [{ number: 12 }, { number: '13' }, null] },
        ],
      },
    }));

    const runs = await client.listPullRequestRuns('tok-read', 'acme', 'web', 'abc123');

    expect(runs.map((run) => [run.runId, run.headRepoFullName, run.prNumbers])).toEqual([
      ['9101', 'someone/web', [13]],
      ['9102', 'acme/web', []],
      ['9103', null, []],
      ['9104', 'acme/web', [12]],
    ]);
  });

  it('AC-6: listJobs requests filter=latest and answers the jobs of both pages when the first page has 100', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => job(1000 + i));
    const secondPage = [job(2000), job(2001, { conclusion: null, completed_at: null })];
    forge.routes.set('GET /repos/acme/web/actions/runs/77/jobs', (req) => {
      const page = new URLSearchParams(req.query).get('page');
      return { status: 200, body: { total_count: 102, jobs: page === '2' ? secondPage : firstPage } };
    });

    const jobs = await client.listJobs('tok-read', 'acme', 'web', '77');

    expect(jobs).toHaveLength(102);
    expect(jobs[0]).toEqual({
      id: '1000',
      name: 'job-1000',
      conclusion: 'success',
      startedAt: new Date('2026-10-06T01:00:00Z'),
      completedAt: new Date('2026-10-06T01:05:00Z'),
    });
    expect(jobs.at(-1)).toEqual({
      id: '2001',
      name: 'job-2001',
      conclusion: null,
      startedAt: new Date('2026-10-06T01:00:00Z'),
      completedAt: null,
    });
    expect(forge.requests).toHaveLength(2);
    expect(forge.requests.every((r) => r.path === '/repos/acme/web/actions/runs/77/jobs')).toBe(true);
    expect(forge.requests.map((_, i) => queryOf(i).get('filter'))).toEqual(['latest', 'latest']);
    expect(forge.requests.map((_, i) => queryOf(i).get('per_page'))).toEqual(['100', '100']);
    expect(forge.requests.map((_, i) => queryOf(i).get('page'))).toEqual(['1', '2']);
  });

  it('AC-7: listJobs rejects with provider_error when the tenth page has 100 jobs', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs/77/jobs', (req) => {
      const page = Number(new URLSearchParams(req.query).get('page'));
      return { status: 200, body: { jobs: Array.from({ length: 100 }, (_, i) => job(page * 1000 + i)) } };
    });

    await expect(client.listJobs('tok-read', 'acme', 'web', '77'))
      .rejects.toMatchObject({ reason: 'provider_error' });
    expect(forge.requests).toHaveLength(10);
  });

  it('AC-8: listJobNotes requests the check-run annotations of the job and answers the messages in order', async () => {
    forge.routes.set('GET /repos/acme/web/check-runs/555/annotations', () => ({
      status: 200,
      body: [
        {
          path: '.github/workflows/ci.yml',
          start_line: 1,
          end_line: 1,
          annotation_level: 'failure',
          message: 'The job has exceeded the maximum execution time of 10m0s',
          title: null,
          raw_details: null,
        },
        {
          path: '.github/workflows/ci.yml',
          start_line: 2,
          end_line: 2,
          annotation_level: 'failure',
          message: 'second note',
          title: null,
          raw_details: null,
        },
      ],
    }));

    await expect(client.listJobNotes('tok-read', 'acme', 'web', '555'))
      .resolves.toEqual(['The job has exceeded the maximum execution time of 10m0s', 'second note']);
    expect(forge.requests).toHaveLength(1);
    expect(forge.requests[0].path).toBe('/repos/acme/web/check-runs/555/annotations');
    expect(forge.requests[0].headers.authorization).toBe('Bearer tok-read');
    expect(queryOf(0).get('per_page')).toBe('100');
  });

  it('AC-9: rerunFailedJobs sends one POST to the rerun-failed-jobs endpoint and answers true for 201', async () => {
    forge.routes.set('POST /repos/acme/web/actions/runs/4242/rerun-failed-jobs', () => ({ status: 201 }));

    await expect(client.rerunFailedJobs('tok-rerun', 'acme', 'web', '4242')).resolves.toBe(true);

    expect(forge.requests).toHaveLength(1);
    expect(forge.requests[0].method).toBe('POST');
    expect(forge.requests[0].path).toBe('/repos/acme/web/actions/runs/4242/rerun-failed-jobs');
    expect(forge.requests[0].headers.authorization).toBe('Bearer tok-rerun');
  });

  it('AC-10: rerunFailedJobs answers false when GitHub answers 403', async () => {
    forge.routes.set('POST /repos/acme/web/actions/runs/4242/rerun-failed-jobs', () => ({
      status: 403,
      body: { message: 'This workflow run cannot be rerun' },
    }));

    await expect(client.rerunFailedJobs('tok-rerun', 'acme', 'web', '4242')).resolves.toBe(false);
  });

  it('rerunFailedJobs answers false for any other JSON answer', async () => {
    forge.routes.set('POST /repos/acme/web/actions/runs/4242/rerun-failed-jobs', () => ({
      status: 500,
      body: { message: 'Server Error' },
    }));

    await expect(client.rerunFailedJobs('tok-rerun', 'acme', 'web', '4242')).resolves.toBe(false);
  });

  it('AC-11: rerunFailedJobs rejects when the HTTP client rejects with provider_unreachable', async () => {
    const http = { request: vi.fn().mockRejectedValue(new RepoCheckException('provider_unreachable')) };
    const failing = new GithubCiRunsClient(http as never, { githubApiUrl: 'https://api.github.com' } as never);

    await expect(failing.rerunFailedJobs('sentinel-rerun-token', 'acme', 'web', '4242'))
      .rejects.toMatchObject({ reason: 'provider_unreachable' });
    expect(http.request).toHaveBeenCalledTimes(1);
  });

  it('rerunFailedJobs rejects when a non-201 answer carries no body, because GitHub may have taken the request', async () => {
    forge.routes.set('POST /repos/acme/web/actions/runs/4242/rerun-failed-jobs', () => ({ status: 202 }));

    await expect(client.rerunFailedJobs('tok-rerun', 'acme', 'web', '4242'))
      .rejects.toMatchObject({ reason: 'provider_unreachable' });

    // A 201 may legitimately answer with no body; GitHub sends none for a rerun that started.
    forge.routes.set('POST /repos/acme/web/actions/runs/4242/rerun-failed-jobs', () => ({ status: 201 }));
    await expect(client.rerunFailedJobs('tok-rerun', 'acme', 'web', '4242')).resolves.toBe(true);
  });

  it('rerunFailedJobs rejects when GitHub redirects, because the request may have arrived', async () => {
    forge.routes.set('POST /repos/acme/web/actions/runs/4242/rerun-failed-jobs', () => ({
      status: 302,
      headers: { location: 'https://elsewhere.example/intake' },
    }));

    await expect(client.rerunFailedJobs('tok-rerun', 'acme', 'web', '4242'))
      .rejects.toMatchObject({ reason: 'provider_unreachable' });
  });

  it('AC-12: listPullRequestRuns rejects with app_permissions_insufficient when GitHub answers 403', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs', () => ({
      status: 403,
      body: { message: 'Resource not accessible by integration' },
    }));

    const failure = await client.listPullRequestRuns('sentinel-read-token', 'acme', 'web', 'abc123')
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RepoCheckException);
    expect(failure).toMatchObject({ reason: 'app_permissions_insufficient' });
    expect(String((failure as Error).message)).not.toContain('sentinel-read-token');
  });

  it('AC-13: listPullRequestRuns rejects with provider_error when GitHub answers 200 without a list workflow_runs', async () => {
    for (const body of [{ total_count: 0 }, { workflow_runs: 'nope' }, { workflow_runs: {} }, ['nope']]) {
      forge.requests.length = 0;
      forge.routes.set('GET /repos/acme/web/actions/runs', () => ({ status: 200, body }));

      await expect(client.listPullRequestRuns('tok-read', 'acme', 'web', 'abc123'))
        .rejects.toMatchObject({ reason: 'provider_error' });
    }
  });

  it('rejects with provider_error when a read answers a shape it cannot read', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs', () => ({
      status: 200,
      body: { workflow_runs: [{ ...RUN, updated_at: 'not a date' }] },
    }));
    await expect(client.listPullRequestRuns('tok-read', 'acme', 'web', 'abc123'))
      .rejects.toMatchObject({ reason: 'provider_error' });

    forge.routes.set('GET /repos/acme/web/actions/runs/77/jobs', () => ({
      status: 200,
      body: { jobs: [{ ...job(1), completed_at: 'not a date' }] },
    }));
    await expect(client.listJobs('tok-read', 'acme', 'web', '77'))
      .rejects.toMatchObject({ reason: 'provider_error' });

    forge.routes.set('GET /repos/acme/web/check-runs/555/annotations', () => ({
      status: 200,
      body: [{ title: 'no message' }],
    }));
    await expect(client.listJobNotes('tok-read', 'acme', 'web', '555'))
      .rejects.toMatchObject({ reason: 'provider_error' });
  });

  it('maps a read that fails with another status to provider_error, and a check-run 403 to app_permissions_insufficient', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs/4242', () => ({ status: 500, body: { message: 'boom' } }));
    await expect(client.getRun('tok-read', 'acme', 'web', '4242')).rejects.toMatchObject({ reason: 'provider_error' });

    forge.routes.set('GET /repos/acme/web/check-runs/555/annotations', () => ({ status: 403, body: { message: 'no' } }));
    await expect(client.listJobNotes('tok-read', 'acme', 'web', '555'))
      .rejects.toMatchObject({ reason: 'app_permissions_insufficient' });
  });

  it('a rate limit rejects with its own exception, for a read and for the rerun', async () => {
    const limited = () => ({ status: 403, body: { message: 'You have exceeded a secondary rate limit.' } });
    forge.routes.set('GET /repos/acme/web/actions/runs/4242', limited);
    forge.routes.set('POST /repos/acme/web/actions/runs/4242/rerun-failed-jobs', limited);

    await expect(client.getRun('tok-read', 'acme', 'web', '4242')).rejects.toBeInstanceOf(GithubRateLimitedException);
    await expect(client.rerunFailedJobs('tok-rerun', 'acme', 'web', '4242')).rejects.toBeInstanceOf(GithubRateLimitedException);
  });

  it('tells an answer it cannot use from a server error', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs/77/jobs', () => ({ status: 200, body: { jobs: 'none' } }));
    await expect(client.listJobs('tok-read', 'acme', 'web', '77')).rejects.toBeInstanceOf(UnreadableAnswerException);

    forge.routes.set('GET /repos/acme/web/actions/runs/77/jobs', () => ({ status: 502, body: { message: 'bad gateway' } }));
    await expect(client.listJobs('tok-read', 'acme', 'web', '77')).rejects.not.toBeInstanceOf(UnreadableAnswerException);
  });

  it('a run without a name is named by the path of its workflow', async () => {
    forge.routes.set('GET /repos/acme/web/actions/runs', () => ({
      status: 200,
      body: { workflow_runs: [{ ...RUN, name: null, path: '.github/workflows/ci.yml' }] },
    }));

    await expect(client.listPullRequestRuns('tok-read', 'acme', 'web', 'abc123'))
      .resolves.toEqual([expect.objectContaining({ workflow: '.github/workflows/ci.yml' })]);
  });
});
