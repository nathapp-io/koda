import { canRunDbTests } from '../../helpers/test-environment';
import type { MockInstance } from 'vitest';
/**
 * attention-resolved-failures US-004 — the unresolved-failure PR phase of the fleet PR-state refresher (PG).
 * The forge is stubbed on the app's GitHubAppClient instance; DB, refresher and home route are real.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/job-pr-refresh.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { GitHubAppClient } from '../../../src/fleet/git-broker/github-app-client';
import { FleetPrStateRefresher } from '../../../src/fleet/tickets/fleet-pr-state.refresher';
import type { VcsPrStatus } from '../../../src/vcs/types';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';
import { createTestPrismaClient } from '../../helpers/test-prisma';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface HomeSnapshot {
  projects: Array<{ id: string; slug: string; attentionJobs: number }>;
}

describeIntegration('fleet job PR refresh (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  /** A second, unguarded connection standing in for the requeue request that lands mid-read. */
  let other: PrismaClient;
  let world: FleetHttpWorld;
  let refresher: FleetPrStateRefresher;
  let getPullRequest: MockInstance;
  let repo: { owner: string; name: string };
  let n = 0;

  const status = (over: Partial<VcsPrStatus> = {}): VcsPrStatus => ({
    number: 1, state: 'open', draft: false, merged: false, mergedAt: null, mergedBy: null, mergeSha: null, url: 'u', title: 't', ...over,
  });
  /** A pull request read the test resolves when it likes, so a requeue can land while the read is in flight. */
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject };
  };
  const auth = (who: keyof FleetHttpWorld['tokens']) => ({ Authorization: `Bearer ${world.tokens[who]}` });
  const attentionJobsOf = async (who: keyof FleetHttpWorld['tokens']): Promise<number | undefined> => {
    const snapshot = data<HomeSnapshot>(await request(server).get('/api/home').set(auth(who)).expect(200));
    return snapshot.projects.find((project) => project.id === world.projectId)?.attentionJobs;
  };

  /** An unresolved failure of the seeded project whose result names PR `prNumber` of the seeded repo. */
  const failedJob = async (prNumber: number): Promise<string> => {
    n += 1;
    const row = await prisma.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'RUN', feature: `job-pr-refresh-${n}`,
        profiles: [], maxCostUsd: new Prisma.Decimal('1'), selectorLabels: [], requestedById: world.ids.dev,
        state: 'ESCALATED', leaseEpoch: 1, finishedAt: new Date(),
        resultPrUrl: `https://github.com/${repo.owner}/${repo.name}/pull/${prNumber}`,
      },
      select: { id: true },
    });
    return row.id;
  };
  const jobPrColumns = (id: string) => prisma.fleetJob.findUniqueOrThrow({
    where: { id }, select: { prState: true, prRefreshedAt: true },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    other = createTestPrismaClient();
    world = await seedFleetHttpWorld(server, prisma);
    repo = await prisma.fleetRepo.findUniqueOrThrow({ where: { id: world.repoId }, select: { owner: true, name: true } });
    refresher = app.get(FleetPrStateRefresher);
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'mintInstallationToken').mockResolvedValue({ token: 'ghs_test', expiresAt: new Date(Date.now() + 3_600_000) });
    getPullRequest = vi.spyOn(github, 'getPullRequest');
  });
  beforeEach(async () => {
    getPullRequest.mockReset();
    // Each pass reads every unresolved failure of the database, so the failures of an earlier test are removed here.
    await prisma.fleetJob.deleteMany({});
  });
  afterAll(async () => {
    await other?.$disconnect();
    await app.close();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-9: a merged job pull request leaves the project no attention jobs on GET /api/home', async () => {
    const jobId = await failedJob(12);
    getPullRequest.mockResolvedValue(status({ number: 12, state: 'closed', merged: true, mergeSha: 'abc' }));

    expect(await attentionJobsOf('dev')).toBe(1);

    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ checked: 1, changed: 1, failedRepos: 0 }));

    expect(getPullRequest).toHaveBeenCalledWith('ghs_test', repo.owner, repo.name, 12);
    expect(await jobPrColumns(jobId)).toEqual({ prState: 'merged', prRefreshedAt: expect.any(Date) });
    expect(await attentionJobsOf('dev')).toBe(0);
  });

  // The conditional write of US-003 fences a refresh read from the requeue that lands while it is in flight: the
  // job is no longer a failure, so the late answer stores nothing.
  it('AC-13: a job requeued while its pull request is read stores neither prState nor prRefreshedAt', async () => {
    const jobId = await failedJob(15);
    getPullRequest.mockImplementation(async () => {
      // A separate connection stands in for the requeue request, exactly as it would write from its own request.
      await other.fleetJob.update({
        where: { id: jobId }, data: { state: 'QUEUED', finishedAt: null, prState: null, prRefreshedAt: null },
      });
      return status({ number: 15, state: 'closed', merged: true });
    });

    // The pull request was read — the phase ran and tried to store its answer.
    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ checked: 1, changed: 0 }));

    expect(getPullRequest).toHaveBeenCalledWith('ghs_test', repo.owner, repo.name, 15);
    expect(await jobPrColumns(jobId)).toEqual({ prState: null, prRefreshedAt: null });
  });

  // Branch fix B2: the fence is the attempt (leaseEpoch), so a requeue that failed again before its old read
  // answered is still untouched — the stale merged/closed answer would otherwise hide the new failure for good.
  it('B2: a requeue followed by another failure while the old read is outstanding stores nothing for the old attempt', async () => {
    const jobId = await failedJob(16);
    const gate = deferred<VcsPrStatus>();
    getPullRequest.mockImplementation(() => gate.promise);

    const pass = refresher.refresh();
    await vi.waitFor(() => expect(getPullRequest).toHaveBeenCalledWith('ghs_test', repo.owner, repo.name, 16));

    // The requeue starts a new attempt (leaseEpoch + 1) and the new attempt fails before the old read answers.
    await other.fleetJob.update({
      where: { id: jobId },
      data: { state: 'QUEUED', finishedAt: null, prState: null, prRefreshedAt: null, leaseEpoch: { increment: 1 } },
    });
    await other.fleetJob.update({ where: { id: jobId }, data: { state: 'FAILED', finishedAt: new Date() } });

    gate.resolve(status({ number: 16, state: 'closed', merged: true }));
    await expect(pass).resolves.toEqual(expect.objectContaining({ checked: 1, changed: 0 }));

    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId }, select: { prState: true, prRefreshedAt: true, leaseEpoch: true } }))
      .toEqual({ prState: null, prRefreshedAt: null, leaseEpoch: 2 });
  });
});
