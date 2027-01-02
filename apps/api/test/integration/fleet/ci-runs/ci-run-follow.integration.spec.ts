/**
 * operator-ci-rerun US-005: the CI watch follows the stored rows, against PostgreSQL with a fake GitHub
 * (an in-process HTTP server the real GitHub App client and the real Actions client read).
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-runs/ci-run-follow.integration.spec.ts
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testFleetConfig } from '../../../../src/common/test-helpers/fleet-config';
import { CiRunPoller } from '../../../../src/fleet/ci-runs/ci-run.poller';
import { GithubCiRunsClient } from '../../../../src/fleet/ci-runs/github-ci-runs.client';
import { PrismaCiRunRepository } from '../../../../src/fleet/ci-runs/prisma-ci-run.repository';
import { FleetHttpClient } from '../../../../src/fleet/git-broker/fleet-http-client';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { startFakeForge, type FakeForge } from '../../../helpers/fake-forge';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

const describeDb = canRunDbTests() ? describe : describe.skip;

const T0 = new Date('2027-03-02T12:00:00.000Z');
const DAY_MS = 86_400_000;
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);
const INSTALLATION_ID = 7n;
/** The token the fake GitHub mints; it must never reach a log line. */
const MINTED = 'sentinel-ci-follow-token';

interface PrFixture {
  number: number;
  headSha: string;
  /** `owner/name` of the head repository; a fork names another repository. */
  headRepo: string;
}
interface RunFixture {
  id: string;
  headSha: string;
  workflow?: string;
  attempt?: number;
  status?: string;
  conclusion?: string | null;
  updatedAt?: Date;
  /** The pull requests GitHub associates the run with; defaults to the world's pull requests of its commit. */
  prs?: number[];
  /** `owner/name` of the run's head repository; defaults to the repository itself. */
  headRepo?: string;
}
interface GithubWorld {
  prs?: PrFixture[];
  runs?: RunFixture[];
}
interface RepoRef {
  owner: string;
  name: string;
}

const iso = (date: Date): string => date.toISOString();
const manyPrs = (count: number): PrFixture[] =>
  Array.from({ length: count }, (_, i) => ({ number: i + 1, headSha: `sha-${i + 1}`, headRepo: 'acme/web' }));

describeDb('CiRunPoller follow (PG)', () => {
  const prisma = createTestPrismaClient();
  const repository = new PrismaCiRunRepository({ client: prisma } as never);
  const keyDir = mkdtempSync(join(tmpdir(), 'koda-ci-follow-'));
  let forge: FakeForge;
  let poller: CiRunPoller;
  let seq = 0;

  const watchedRepo = async (over: Record<string, unknown> = {}) => {
    const project = await prisma.project.create({
      data: { name: 'ci-follow', slug: `ci-follow-${++seq}`, key: `CIF${seq}` },
    });
    return prisma.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'web', defaultBranch: 'main',
        githubInstallationId: INSTALLATION_ID, createdById: 'u1',
        ciRerun: true, ciRerunEnabledAt: minutes(-90), ...over,
      },
    });
  };

  /** An open row as US-004 stored it when the run ended badly at its first attempt. */
  const openRow = (repoId: string, over: Record<string, unknown> = {}) => prisma.fleetCiRun.create({
    data: {
      repoId,
      runId: '1001',
      workflow: 'CI',
      prNumber: 12,
      headSha: 'sha-12',
      url: 'https://github.com/acme/web/actions/runs/1001',
      timedOutJobs: ['test'],
      blockedBy: null,
      endedAt: minutes(-30),
      attempt: 1,
      status: 'completed',
      conclusion: 'cancelled',
      ...over,
    },
  });

  /**
   * One run as GitHub answers it, with the association GitHub records on it: its head repository and
   * the pull requests it belongs to. A fixture names both outright; the defaults are the repository
   * itself and every pull request of the world that carries the run's head commit.
   */
  const runJson = (repo: RepoRef, run: RunFixture, world: GithubWorld) => ({
    id: Number(run.id),
    name: run.workflow ?? 'CI',
    head_sha: run.headSha,
    run_attempt: run.attempt ?? 1,
    status: run.status ?? 'completed',
    conclusion: run.conclusion === undefined ? 'cancelled' : run.conclusion,
    html_url: `https://github.com/${repo.owner}/${repo.name}/actions/runs/${run.id}`,
    updated_at: iso(run.updatedAt ?? minutes(-5)),
    head_repository: { full_name: run.headRepo ?? `${repo.owner}/${repo.name}` },
    pull_requests: (run.prs ?? (world.prs ?? [])
      .filter((pr) => pr.headSha === run.headSha)
      .map((pr) => pr.number)).map((number) => ({ number })),
  });

  /**
   * What the fake GitHub answers for one repository's pull requests, runs and single run. A run's
   * `getRun` route exists only when the run is listed in `world.runs`: an absent run answers 404.
   */
  const publish = (repo: RepoRef, world: GithubWorld): void => {
    const base = `/repos/${repo.owner}/${repo.name}`;
    forge.routes.set(`GET ${base}/pulls`, () => ({
      status: 200,
      body: (world.prs ?? []).map((pr) => ({
        number: pr.number,
        draft: false,
        updated_at: iso(minutes(-1)),
        head: { sha: pr.headSha, repo: { full_name: pr.headRepo } },
      })),
    }));
    const runs = world.runs ?? [];
    forge.routes.set(`GET ${base}/actions/runs`, (request) => {
      const head = new URLSearchParams(request.query).get('head_sha');
      return {
        status: 200,
        body: {
          workflow_runs: runs.filter((run) => head === null || run.headSha === head)
            .map((run) => runJson(repo, run, world)),
        },
      };
    });
    for (const run of runs) {
      forge.routes.set(`GET ${base}/actions/runs/${run.id}`, () => ({ status: 200, body: runJson(repo, run, world) }));
    }
  };

  beforeAll(async () => {
    await resetDb();
    forge = await startFakeForge();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyFile = join(keyDir, 'app.pem');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));

    const config = testFleetConfig({
      githubAppId: '4242',
      githubAppPrivateKeyFile: keyFile,
      githubAppSlug: 'koda-fleet',
      httpTimeoutMs: 5_000,
    });
    const http = new FleetHttpClient(config);
    const github = new GitHubAppClient(config, { githubApiUrl: forge.url }, http, {} as never);
    const ciRuns = new GithubCiRunsClient(http, { githubApiUrl: forge.url });
    // The repository is built on a plain test client, not the transaction-scoped `PrismaService`, so the
    // transaction manager here only runs the callback (api-data-testing: `run` calls the callback at once).
    const txManager = { run: <T>(fn: () => Promise<T>): Promise<T> => fn() } as never;
    poller = new CiRunPoller(repository, github, ciRuns, txManager, { sweepEnabled: false, ciPollSec: 300 });
  }, 60_000);

  beforeEach(async () => {
    forge.routes.clear();
    forge.requests.length = 0;
    forge.routes.set(`POST /app/installations/${INSTALLATION_ID}/access_tokens`, () => ({
      status: 201, body: { token: MINTED, expires_at: '2027-03-02T13:00:00.000Z' },
    }));
    await prisma.fleetCiRun.deleteMany();
    await prisma.fleetRepo.deleteMany();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await forge?.close();
    await prisma.$disconnect();
    rmSync(keyDir, { recursive: true, force: true });
  });

  /** The answer about pull request 12 itself, which a pass asks for when the list of open ones is full. */
  const publishPullRequest = (over: { state: string; headSha: string }): void => {
    forge.routes.set('GET /repos/acme/web/pulls/12', () => ({
      status: 200,
      body: { number: 12, state: over.state, html_url: 'https://github.com/acme/web/pull/12', head: { sha: over.headSha } },
    }));
  };

  it('AC-1: stores attempt 2 and in_progress on the open row of a run that was started again', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id);
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', attempt: 2, status: 'in_progress', conclusion: null }],
    });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ attempt: 2, status: 'in_progress', conclusion: null, clearedAt: null });
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toEqual(T0);
  });

  it('AC-2: clears the row of a run whose attempt 2 ended with success', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id);
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', attempt: 2, status: 'completed', conclusion: 'success' }],
    });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ attempt: 2, status: 'completed', conclusion: 'success', clearedAt: T0 });
  });

  it('AC-3: leaves the row open of an attempt 2 that ended with failure while the pull request keeps its commit', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id);
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', attempt: 2, status: 'completed', conclusion: 'failure' }],
    });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ attempt: 2, status: 'completed', conclusion: 'failure', clearedAt: null });
  });

  it('AC-4: clears the row of a run whose pull request is no longer open', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id);
    publish(repo, {
      prs: [],
      runs: [{ id: '1001', headSha: 'sha-12', attempt: 1, status: 'completed', conclusion: 'cancelled' }],
    });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.clearedAt).toEqual(T0);
  });

  it('B1: clears the row of a closed pull request when another open pull request keeps its commit', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id, { runId: '1001', prNumber: 12, headSha: 'sha-shared' });
    publish(repo, {
      // Pull request 12 is gone; 13 was pushed from the same commit, so reading its commit still lists
      // the closed pull request's run — a run that says it belongs to 12, not to 13.
      prs: [{ number: 13, headSha: 'sha-shared', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-shared', prs: [12], updatedAt: minutes(-5) }],
    });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.clearedAt).toEqual(T0);
  });

  it('B1: leaves the row open while its own pull request is still open on that commit', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id, { runId: '1001', prNumber: 12, headSha: 'sha-shared' });
    publish(repo, {
      prs: [
        { number: 12, headSha: 'sha-shared', headRepo: 'acme/web' },
        { number: 13, headSha: 'sha-shared', headRepo: 'acme/web' },
      ],
      runs: [{ id: '1001', headSha: 'sha-shared', prs: [12], updatedAt: minutes(-5) }],
    });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.clearedAt).toBeNull();
  });

  it('AC-5: stores attempt 2 and success when the rerun ended before the pull request got its new commit', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id);
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-new', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', attempt: 2, status: 'completed', conclusion: 'success' }],
    });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ attempt: 2, status: 'completed', conclusion: 'success', clearedAt: T0 });
  });

  it('AC-6: with 100 open pull requests leaves open a row whose run exists but whose pull request is not among them', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id, { headSha: 'sha-old' });
    publish(repo, {
      prs: manyPrs(100),
      runs: [{ id: '1001', headSha: 'sha-old', attempt: 2, status: 'in_progress', conclusion: null }],
    });

    // Its pull request is open on the row's commit; it is only past the hundred GitHub listed.
    publishPullRequest({ state: 'open', headSha: 'sha-old' });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ attempt: 2, status: 'in_progress', clearedAt: null });
  });

  it.each([
    ['closed', { state: 'closed', headSha: 'sha-old' }],
    ['on a newer commit', { state: 'open', headSha: 'sha-new' }],
  ])('with 100 open pull requests clears a row whose own pull request is %s', async (_what, pullRequest) => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id, { headSha: 'sha-old' });
    publish(repo, {
      prs: manyPrs(100),
      runs: [{ id: '1001', headSha: 'sha-old', attempt: 2, status: 'completed', conclusion: 'failure' }],
    });
    publishPullRequest(pullRequest);

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ attempt: 2, conclusion: 'failure', clearedAt: T0 });
  });

  it('AC-7: with 100 open pull requests clears the row of a run for which getRun answers null', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id, { headSha: 'sha-old' });
    // The row's run is in no list and has no `getRun` route, so GitHub answers 404.
    publish(repo, { prs: manyPrs(100), runs: [] });

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.clearedAt).toEqual(T0);
  });

  it('AC-8: with 100 open pull requests sets ciCheckedAt', async () => {
    const repo = await watchedRepo();
    publish(repo, { prs: manyPrs(100), runs: [] });

    await poller.poll(T0);

    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toEqual(T0);
  });

  it('AC-9: when GitHub rejects for a repository, poll clears none of its rows', async () => {
    const repo = await watchedRepo();
    const row = await openRow(repo.id);
    publish(repo, { prs: [], runs: [] });
    // The open row's `getRun` read rejects: the whole repository pass must leave its row untouched.
    forge.routes.set('GET /repos/acme/web/actions/runs/1001', () => ({ status: 500, body: { message: 'boom' } }));

    await poller.poll(T0);

    const after = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ attempt: 1, conclusion: 'cancelled', clearedAt: null });
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toBeNull();
  });

  it('AC-10: deletes a row that was cleared 31 days ago and keeps one cleared 29 days ago', async () => {
    const repo = await watchedRepo();
    const old = await openRow(repo.id, {
      runId: '1001', clearedAt: new Date(T0.getTime() - 31 * DAY_MS),
    });
    const recent = await openRow(repo.id, {
      runId: '1002', headSha: 'sha-13', clearedAt: new Date(T0.getTime() - 29 * DAY_MS),
    });
    publish(repo, { prs: [], runs: [] });

    await poller.poll(T0);

    const ids = (await prisma.fleetCiRun.findMany({ where: { repoId: repo.id }, select: { id: true } }))
      .map((row) => row.id);
    expect(ids).toEqual([recent.id]);
    expect(ids).not.toContain(old.id);
  });
});
