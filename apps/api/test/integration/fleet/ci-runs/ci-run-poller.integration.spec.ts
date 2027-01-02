/**
 * operator-ci-rerun US-004: the CI watch over the watched repositories, against PostgreSQL with a fake
 * GitHub (an in-process HTTP server the real GitHub App client and the real Actions client read).
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-runs/ci-run-poller.integration.spec.ts
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { NathApplication } from '@nathapp/nestjs-app';
import { testFleetConfig } from '../../../../src/common/test-helpers/fleet-config';
import { CiRunPoller } from '../../../../src/fleet/ci-runs/ci-run.poller';
import { CiRunsModule } from '../../../../src/fleet/ci-runs/ci-runs.module';
import { GithubCiRunsClient } from '../../../../src/fleet/ci-runs/github-ci-runs.client';
import { PrismaCiRunRepository } from '../../../../src/fleet/ci-runs/prisma-ci-run.repository';
import { FleetModule } from '../../../../src/fleet/fleet.module';
import { FleetHttpClient } from '../../../../src/fleet/git-broker/fleet-http-client';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { startFakeForge, type FakeForge } from '../../../helpers/fake-forge';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

const describeDb = canRunDbTests() ? describe : describe.skip;

const T0 = new Date('2027-03-02T12:00:00.000Z');
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);
const INSTALLATION_ID = 7n;
/** The token the fake GitHub mints; it must never reach a log line. */
const MINTED = 'sentinel-ci-watch-token';
const TIME_LIMIT_NOTE = 'The job has exceeded the maximum execution time of 10m0s';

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
  /** The pull requests GitHub associates the run with; defaults to the pull request of the fixture. */
  prs?: number[];
  /** `owner/name` of the run's head repository; a fork's run names the fork. */
  headRepo?: string;
}
interface JobFixture {
  id: string;
  name: string;
  conclusion: string | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
  notes?: string[];
}
interface GithubWorld {
  prs?: PrFixture[];
  runs?: RunFixture[];
  jobs?: Record<string, JobFixture[]>;
}
interface RepoRef {
  owner: string;
  name: string;
}

const iso = (date: Date): string => date.toISOString();

describeDb('CiRunPoller (PG)', () => {
  const prisma = createTestPrismaClient();
  /** Statements the repository issued through the counting client: one per delegate call or raw read. */
  const counts = { statements: 0 };
  /** The test client, wrapped so the statements of a pass can be counted. */
  const countingClient = (): unknown => new Proxy(prisma as unknown as Record<string, unknown>, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        const fn = (value as (...args: unknown[]) => unknown).bind(target);
        return (...args: unknown[]) => { counts.statements += 1; return fn(...args); };
      }
      if (value !== null && typeof value === 'object') {
        return new Proxy(value as Record<string, unknown>, {
          get(delegate, member): unknown {
            const found = Reflect.get(delegate, member, delegate);
            if (typeof found !== 'function') return found;
            return (...args: unknown[]) => {
              counts.statements += 1;
              return (found as (...a: unknown[]) => unknown).apply(delegate, args);
            };
          },
        });
      }
      return value;
    },
  });
  const repository = new PrismaCiRunRepository({ client: countingClient() } as never);
  const keyDir = mkdtempSync(join(tmpdir(), 'koda-ci-watch-'));
  let forge: FakeForge;
  let poller: CiRunPoller;
  let seq = 0;

  const watchedRepo = async (over: Record<string, unknown> = {}) => {
    const project = await prisma.project.create({
      data: { name: 'ci-watch', slug: `ci-watch-${++seq}`, key: `CIW${seq}` },
    });
    return prisma.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'web', defaultBranch: 'main',
        githubInstallationId: INSTALLATION_ID, createdById: 'u1',
        ciRerun: true, ciRerunEnabledAt: minutes(-90), ...over,
      },
    });
  };

  /** What the fake GitHub answers for one repository's pull requests, runs, jobs and annotations. */
  const publish = (repo: RepoRef, world: GithubWorld): void => {
    const base = `/repos/${repo.owner}/${repo.name}`;
    const fullName = `${repo.owner}/${repo.name}`;
    forge.routes.set(`GET ${base}/pulls`, () => ({
      status: 200,
      body: (world.prs ?? []).map((pr) => ({
        number: pr.number,
        draft: false,
        updated_at: iso(minutes(-1)),
        head: { sha: pr.headSha, repo: { full_name: pr.headRepo } },
      })),
    }));
    // A run's association as GitHub records it: its head repository, and the pull requests it belongs to.
    // A fixture names both outright; the defaults are the repository itself and every pull request of the
    // world that carries the run's head commit.
    const association = (run: RunFixture) => ({
      head_repository: { full_name: run.headRepo ?? fullName },
      pull_requests: (run.prs ?? (world.prs ?? [])
        .filter((pr) => pr.headSha === run.headSha)
        .map((pr) => pr.number)).map((number) => ({ number })),
    });
    forge.routes.set(`GET ${base}/actions/runs`, (request) => {
      const head = new URLSearchParams(request.query).get('head_sha');
      return {
        status: 200,
        body: {
          workflow_runs: (world.runs ?? []).filter((run) => head === null || run.headSha === head).map((run) => ({
            id: Number(run.id),
            name: run.workflow ?? 'CI',
            head_sha: run.headSha,
            run_attempt: run.attempt ?? 1,
            status: run.status ?? 'completed',
            conclusion: run.conclusion === undefined ? 'cancelled' : run.conclusion,
            html_url: `https://github.com/${repo.owner}/${repo.name}/actions/runs/${run.id}`,
            updated_at: iso(run.updatedAt ?? minutes(-5)),
            ...association(run),
          })),
        },
      };
    });
    for (const [runId, jobs] of Object.entries(world.jobs ?? {})) {
      forge.routes.set(`GET ${base}/actions/runs/${runId}/jobs`, () => ({
        status: 200,
        body: {
          jobs: jobs.map((job) => ({
            id: Number(job.id),
            name: job.name,
            conclusion: job.conclusion,
            started_at: job.startedAt ? iso(job.startedAt) : null,
            completed_at: job.completedAt ? iso(job.completedAt) : null,
          })),
        },
      }));
      for (const job of jobs) {
        forge.routes.set(`GET ${base}/check-runs/${job.id}/annotations`, () => ({
          status: 200,
          body: (job.notes ?? []).map((message) => ({ message })),
        }));
      }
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

  it('AC-1: stores a row naming both jobs when two jobs of a run hit the time limit', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', conclusion: 'cancelled', updatedAt: minutes(-5) }],
      jobs: {
        1001: [
          { id: '201', name: 'test', conclusion: 'cancelled', startedAt: minutes(-20), completedAt: minutes(-10), notes: [TIME_LIMIT_NOTE] },
          { id: '202', name: 'lint', conclusion: 'cancelled', startedAt: minutes(-20), completedAt: minutes(-11), notes: [TIME_LIMIT_NOTE] },
        ],
      },
    });

    await poller.poll(T0);

    const rows = await prisma.fleetCiRun.findMany({ where: { repoId: repo.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      runId: '1001',
      workflow: 'CI',
      prNumber: 12,
      headSha: 'sha-12',
      url: 'https://github.com/acme/web/actions/runs/1001',
      timedOutJobs: ['test', 'lint'],
      blockedBy: null,
      endedAt: minutes(-5),
      attempt: 1,
      status: 'completed',
      conclusion: 'cancelled',
      rerunRequestedAt: null,
      clearedAt: null,
    });
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toEqual(T0);
  });

  it('AC-2: stores nothing for a pull request whose head repository is a fork', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'someone/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', conclusion: 'cancelled', updatedAt: minutes(-5) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }] },
    });

    await poller.poll(T0);

    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(0);
    // A fork's runs are never read: the head filter decides before step 2.
    expect(forge.requests.filter((request) => request.path.endsWith('/actions/runs'))).toEqual([]);
  });

  it('AC-3: stores the row of a pull request whose head repository differs only in case', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'ACME/WEB' }],
      runs: [{ id: '1001', headSha: 'sha-12', conclusion: 'cancelled', updatedAt: minutes(-5) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }] },
    });

    await poller.poll(T0);

    const rows = await prisma.fleetCiRun.findMany({ where: { repoId: repo.id } });
    expect(rows.map((row) => row.runId)).toEqual(['1001']);
    expect(rows[0]?.timedOutJobs).toEqual(['test']);
  });

  it('B1: stores only the run of the internal pull request when a fork pull request shares its commit', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [
        { number: 12, headSha: 'sha-12', headRepo: 'acme/web' },
        { number: 13, headSha: 'sha-12', headRepo: 'someone/web' },
      ],
      runs: [
        // The two runs are indistinguishable by commit and event: only the run's own association tells them apart.
        { id: '1001', headSha: 'sha-12', prs: [12], headRepo: 'acme/web', updatedAt: minutes(-5) },
        { id: '1002', headSha: 'sha-12', prs: [13], headRepo: 'someone/web', updatedAt: minutes(-5) },
      ],
      jobs: {
        1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }],
        1002: [{ id: '202', name: 'fork-test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }],
      },
    });

    await poller.poll(T0);

    const rows = await prisma.fleetCiRun.findMany({ where: { repoId: repo.id } });
    expect(rows.map((row) => [row.runId, row.prNumber])).toEqual([['1001', 12]]);
    expect(rows[0]?.headSha).toBe('sha-12');
    // The fork's run is never even read: its association decides before the jobs are.
    expect(forge.requests.filter((request) => request.path.endsWith('/actions/runs/1002/jobs'))).toEqual([]);
  });

  it('B1: stores nothing for a run whose head repository is a fork but whose pull request number is the internal one', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', prs: [12], headRepo: 'someone/web', updatedAt: minutes(-5) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }] },
    });

    await poller.poll(T0);

    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(0);
  });

  it('B1: stores nothing for a run that belongs to another pull request sharing the same commit', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [
        // A closed pull request (#99) of the same repository left its run on this commit.
        { id: '1001', headSha: 'sha-12', prs: [99], updatedAt: minutes(-5) },
        // A run GitHub associates with no pull request at all is not this pull request's either.
        { id: '1002', headSha: 'sha-12', prs: [], updatedAt: minutes(-5) },
      ],
      jobs: {
        1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }],
        1002: [{ id: '202', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }],
      },
    });

    await poller.poll(T0);

    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(0);
  });

  it('AC-4: stores nothing for a run updated before ciRerunEnabledAt', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', conclusion: 'cancelled', updatedAt: minutes(-120) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }] },
    });

    await poller.poll(T0);

    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(0);
  });

  it('AC-5: stores a row with an empty timedOutJobs for a run that failed by itself', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', conclusion: 'failure', updatedAt: minutes(-5) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'failure', startedAt: minutes(-20), completedAt: minutes(-10) }] },
    });

    await poller.poll(T0);

    const rows = await prisma.fleetCiRun.findMany({ where: { repoId: repo.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: '1001', conclusion: 'failure', timedOutJobs: [], blockedBy: null });
    // Only remembered: nothing ran out of time, so no later pass follows it.
    expect(rows[0]?.clearedAt).not.toBeNull();
  });

  it('AC-6: the next poll does not call listJobs for a run that has a row', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', conclusion: 'cancelled', updatedAt: minutes(-5) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }] },
    });
    await poller.poll(T0);
    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(1);

    const seen = forge.requests.length;
    await poller.poll(T0);

    const readAfter = forge.requests.slice(seen);
    expect(readAfter.filter((request) => request.path.endsWith('/jobs'))).toEqual([]);
    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(1);
  });

  it('AC-7: stores nothing for a run without a row that is at attempt 2', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', conclusion: 'cancelled', attempt: 2, updatedAt: minutes(-5) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }] },
    });

    await poller.poll(T0);

    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(0);
    expect(forge.requests.filter((request) => request.path.endsWith('/jobs'))).toEqual([]);
  });

  it('AC-8/AC-9: a rejection for the first repository leaves it unchecked and the second is stamped', async () => {
    const first = await watchedRepo({ id: 'ci-watch-a', name: 'alpha', ciCheckedAt: minutes(-30) });
    const second = await watchedRepo({ id: 'ci-watch-b', name: 'beta', ciCheckedAt: minutes(-30) });
    // Nothing is published for the first repository: the fake GitHub answers it 404, so the read fails.
    publish(second, { prs: [], runs: [] });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();

    await poller.poll(T0);

    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: first.id } })).ciCheckedAt)
      .toEqual(minutes(-30));
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: second.id } })).ciCheckedAt).toEqual(T0);
    const warnings = warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((line) => line.includes('acme/alpha'))).toBe(true);
    expect(warnings.some((line) => line.includes('provider_error'))).toBe(true);
    expect(warnings.join(' ')).not.toContain(MINTED);
  });

  it('leaves a repository untouched when a later read of the same repository fails', async () => {
    const repo = await watchedRepo();
    publish(repo, {
      prs: [
        { number: 12, headSha: 'sha-12', headRepo: 'acme/web' },
        { number: 13, headSha: 'sha-13', headRepo: 'acme/web' },
      ],
      runs: [
        { id: '1001', headSha: 'sha-12', conclusion: 'cancelled', updatedAt: minutes(-5) },
        { id: '1002', headSha: 'sha-13', conclusion: 'cancelled', updatedAt: minutes(-5) },
      ],
      jobs: {
        1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }],
        1002: [{ id: '202', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }],
      },
    });
    // The second pull request's runs cannot be read: the first one's row must not be stored either.
    const runsPath = `GET /repos/${repo.owner}/${repo.name}/actions/runs`;
    const runs = forge.routes.get(runsPath);
    if (runs === undefined) throw new Error('the runs route was not published');
    forge.routes.set(runsPath, (request) => (
      new URLSearchParams(request.query).get('head_sha') === 'sha-13'
        ? { status: 500, body: { message: 'boom' } }
        : runs(request)
    ));

    await poller.poll(T0);

    const rows = await prisma.fleetCiRun.findMany({ where: { repoId: repo.id } });
    expect(rows).toEqual([]);
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toBeNull();
  });

  it('B4: discards the whole pass when the repository is disabled while it reads GitHub', async () => {
    const repo = await watchedRepo({ ciCheckedAt: null });
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', updatedAt: minutes(-5) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }] },
    });
    // The pass has read the repository row before the disable; the disable lands while it reads GitHub.
    const open = repository.findOpen.bind(repository);
    let fired = false;
    vi.spyOn(repository, 'findOpen').mockImplementation(async (repoId, page) => {
      if (!fired) {
        fired = true;
        await prisma.fleetRepo.update({
          where: { id: repo.id }, data: { ciRerun: false, ciRerunEnabledAt: null, ciCheckedAt: null },
        });
      }
      return open(repoId, page);
    });

    await poller.poll(T0);

    // Neither the row nor the freshness of the period that was turned off is written back.
    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(0);
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toBeNull();
  });

  it('B4: discards the whole pass when the switch was turned off and on again while it reads GitHub', async () => {
    const repo = await watchedRepo({ ciRerunEnabledAt: minutes(-90), ciCheckedAt: null });
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: [{ id: '1001', headSha: 'sha-12', updatedAt: minutes(-5) }],
      jobs: { 1001: [{ id: '201', name: 'test', conclusion: 'cancelled', notes: [TIME_LIMIT_NOTE] }] },
    });
    const open = repository.findOpen.bind(repository);
    let fired = false;
    vi.spyOn(repository, 'findOpen').mockImplementation(async (repoId, page) => {
      if (!fired) {
        fired = true;
        // Off, then on again a minute ago: this pass read the runs of the period before.
        await prisma.fleetRepo.update({
          where: { id: repo.id }, data: { ciRerun: false, ciRerunEnabledAt: null, ciCheckedAt: null },
        });
        await prisma.fleetRepo.update({
          where: { id: repo.id }, data: { ciRerun: true, ciRerunEnabledAt: minutes(-1), ciCheckedAt: null },
        });
      }
      return open(repoId, page);
    });

    await poller.poll(T0);

    // The run ended before the new enablement moment, and the old period's read does not stamp the new one.
    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(0);
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toBeNull();
  });

  it('B6: a pass over three hundred open rows writes a bounded number of statements and still stamps freshness', async () => {
    const repo = await watchedRepo({ ciCheckedAt: null });
    const rowCount = 300;
    const runId = (i: number): string => String(3000 + i);
    /** The first fifty rows' runs moved on to a second attempt; the other rows' runs are exactly as stored. */
    const movedOn = (i: number): boolean => i < 50;
    await prisma.fleetCiRun.createMany({
      data: Array.from({ length: rowCount }, (_, i) => ({
        repoId: repo.id,
        runId: runId(i),
        workflow: 'CI',
        prNumber: 12,
        headSha: 'sha-12',
        url: `https://github.com/acme/web/actions/runs/${runId(i)}`,
        timedOutJobs: ['test'],
        blockedBy: null,
        endedAt: minutes(-30),
        attempt: 1,
        status: 'completed',
        conclusion: 'cancelled',
        rerunRequestedAt: null,
        clearedAt: null,
      })),
    });
    publish(repo, {
      prs: [{ number: 12, headSha: 'sha-12', headRepo: 'acme/web' }],
      runs: Array.from({ length: rowCount }, (_, i) => ({
        id: runId(i),
        headSha: 'sha-12',
        prs: [12],
        attempt: movedOn(i) ? 2 : 1,
        status: movedOn(i) ? 'in_progress' : 'completed',
        conclusion: movedOn(i) ? null : 'cancelled',
        updatedAt: minutes(-5),
      })),
    });
    counts.statements = 0;

    await poller.poll(T0);

    // A statement per row would be at least three hundred; the pass is pages and batches.
    expect(counts.statements).toBeLessThan(15);
    const changed = await prisma.fleetCiRun.findMany({
      where: { repoId: repo.id, attempt: 2 }, select: { runId: true },
    });
    expect(changed).toHaveLength(50);
    expect((await prisma.fleetCiRun.findMany({ where: { repoId: repo.id, attempt: 1 } }))).toHaveLength(rowCount - 50);
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toEqual(T0);
  });

  it('stamps ciCheckedAt when the repository has no open pull requests at all', async () => {
    const repo = await watchedRepo();
    publish(repo, {});

    await poller.poll(T0);

    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciCheckedAt).toEqual(T0);
    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(0);
  });
});

describeDb('CiRunPoller wiring (PG)', () => {
  let app: NathApplication | undefined;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
  }, 90_000);

  afterAll(async () => {
    await app?.close();
  });

  it('AC-15: the started application resolves CiRunPoller through FleetModule', () => {
    const poller = app?.get(CiRunPoller, { strict: false });
    expect(poller).toBeInstanceOf(CiRunPoller);
    const imports = (Reflect.getMetadata('imports', FleetModule) as unknown[] | undefined) ?? [];
    expect(imports).toContain(CiRunsModule);
    const providers = (Reflect.getMetadata('providers', CiRunsModule) as unknown[] | undefined) ?? [];
    expect(providers).toContain(CiRunPoller);
  });
});
