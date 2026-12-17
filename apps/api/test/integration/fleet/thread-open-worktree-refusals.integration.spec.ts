import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-grow-in-place US-010 — the runner's open-worktree route's refusals (PG).
 *
 * `POST /api/fleet/runner/jobs/:jobId/thread-worktrees?leaseEpoch=<n>` answers every validation refusal as
 * `{ ok: false, reason }` data on HTTP 200 (never an HTTP error, never a `ThreadWorktree` row): a thread that is
 * not an ACTIVE PROJECT thread (`thread_not_project`), a repository the thread's project does not own
 * (`repo_unknown`), one the session cannot fetch (`repo_not_fetchable`), a feature outside the dispatch pattern
 * (`feature_invalid`), a base ref that climbs (`baseRef_invalid`), a requester without `thread.create` in the
 * project (`forbidden`), a second feature on a repository the thread already opened (`worktree_exists`) and a
 * repository/feature another ACTIVE thread already holds (`feature_taken`). The authorized same-feature reopen
 * stays idempotent: `{ ok: true, created: false }` with the same worktree.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-open-worktree-refusals.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { VCS_CFG, IVcsConfig } from '../../../src/config/vcs.config';
import { cloneUrlFor } from '../../../src/fleet/git-broker/clone-url';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, FleetHttpWorld, enrollRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor, type SeedThreadOptions, type ThreadJobSeed } from '../../helpers/thread-fixtures';
import { fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 20_000 });
const ENV = ['FLEET_THREADS_ENABLED'] as const;

/** The route's own answer: `{ ok, worktree, created }` or `{ ok: false, reason }`. */
type OpenAnswer = { ok: true; created: boolean; worktree: ThreadWorktreeAnswer } | { ok: false; reason: string };
interface ThreadWorktreeAnswer {
  repoId: string; owner: string; name: string; defaultBranch: string; cloneUrl: string; feature: string; baseRef: string;
}

/** A runner that can host thread worktrees; the open route itself only fences the lease. */
const threadCaps = (over: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  ...FLEET_CAPS, threadBackends: { native: ['m1'], acp: [] }, threadWrite: true, threadWorktrees: true, ...over,
});

describeIntegration('fleet runner open-worktree route refusals (PG, US-010)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  /** The route with the suite's runner key at lease epoch 1; the body defaults to `acme/app` feature `f`. */
  const open = (jobId: string, body: Record<string, unknown> = { repo: 'acme/app', feature: 'f' }) =>
    request(server)
      .post(`/api/fleet/runner/jobs/${jobId}/thread-worktrees?leaseEpoch=1`)
      .set({ Authorization: `Bearer ${runner.apiKey}` })
      .send(body);

  /** Asserts the route answered HTTP 200 with the refusal data `{ ok: false, reason }`. */
  const refuse = async (jobId: string, body: Record<string, unknown>, reason: string): Promise<void> => {
    const res = await open(jobId, body).expect(200);
    expect(data<OpenAnswer>(res)).toEqual({ ok: false, reason });
  };

  /** A PROJECT thread with its RUNNING SESSION job held by the suite's runner at lease epoch 1. */
  const projectJob = (over: SeedThreadOptions = {}): Promise<ThreadJobSeed> =>
    seedThreadJobFor(prisma, world, runner, { kind: 'PROJECT', ...over });

  const worktreesOf = (threadId: string) => prisma.threadWorktree.findMany({ where: { threadId } });

  /** A worktree row on a thread, as an earlier open leaves it. */
  const seedWorktree = (threadId: string, feature: string) =>
    prisma.threadWorktree.create({
      data: { threadId, repoId: world.repoId, feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md` },
    });

  /** A repository of the project the session cannot fetch: a GitHub row with no installation. */
  const unfetchableRepo = () => prisma.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `plain-${++seq}`,
      defaultBranch: 'trunk', githubInstallationId: null, createdById: world.ids.root,
    },
  });

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, `open-worktree-refusals-${++seq}`, { capabilities: threadCaps() });
    await prisma.runner.update({
      where: { id: runner.runnerId },
      data: { protocolVersion: 4, enabled: true, lastSeenAt: new Date(), capacity: 1, threadCapacity: 64 },
    });
  }, 60_000);

  beforeEach(async () => {
    // Every case seeds its own threads, jobs and worktrees; the feature claim is per (repository, feature), so no
    // earlier case's thread may hold a feature this case opens.
    await prisma.fleetJob.deleteMany({});
    await prisma.chatThread.deleteMany({});
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("AC-1: a second feature on a repository the thread already opened answers worktree_exists", async () => {
    const s = await projectJob();
    const existing = await seedWorktree(s.threadId, 'f');

    await refuse(s.jobId, { repo: 'acme/app', feature: 'g' }, 'worktree_exists');

    expect(await worktreesOf(s.threadId)).toEqual([
      expect.objectContaining({ id: existing.id, repoId: world.repoId, feature: 'f' }),
    ]);
  });

  it('AC-2: a repository and feature held by another ACTIVE thread answers feature_taken', async () => {
    const holder = await projectJob();
    await seedWorktree(holder.threadId, 'f');
    const requester = await projectJob();

    await refuse(requester.jobId, { repo: 'acme/app', feature: 'f' }, 'feature_taken');

    expect(await worktreesOf(requester.threadId)).toEqual([]);
    expect(await worktreesOf(holder.threadId)).toHaveLength(1);
  });

  it('AC-3: a repository of another project answers repo_unknown', async () => {
    const foreign = await prisma.fleetRepo.findUniqueOrThrow({ where: { id: world.foreignRepoId } });
    const s = await projectJob();

    await refuse(s.jobId, { repo: `${foreign.owner}/${foreign.name}`, feature: 'f' }, 'repo_unknown');

    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-4: a GitHub repository of the project with no installation answers repo_not_fetchable', async () => {
    const repo = await unfetchableRepo();
    const s = await projectJob();

    await refuse(s.jobId, { repo: `acme/${repo.name}`, feature: 'f' }, 'repo_not_fetchable');

    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-5: a feature outside the dispatch feature pattern answers feature_invalid', async () => {
    const s = await projectJob();

    await refuse(s.jobId, { repo: 'acme/app', feature: 'Bad Feature' }, 'feature_invalid');

    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-6: a baseRef that climbs out with .. answers baseRef_invalid', async () => {
    const s = await projectJob();

    await refuse(s.jobId, { repo: 'acme/app', feature: 'f', baseRef: 'main..evil' }, 'baseRef_invalid');

    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-7: a job requester without thread.create in the project answers forbidden', async () => {
    const s = await projectJob({ createdById: world.ids.viewer });

    await refuse(s.jobId, { repo: 'acme/app', feature: 'f' }, 'forbidden');

    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it("AC-8: a REPO thread's SESSION job answers thread_not_project", async () => {
    const s = await seedThreadJobFor(prisma, world, runner, { kind: 'REPO' });

    await refuse(s.jobId, { repo: 'acme/app', feature: 'f' }, 'thread_not_project');

    // The REPO thread keeps only its creation worktree; the refused open wrote nothing.
    expect(await worktreesOf(s.threadId)).toEqual([
      expect.objectContaining({ repoId: world.repoId, feature: 'add-auth' }),
    ]);
  });

  it("AC-9: an ARCHIVED PROJECT thread's job answers thread_not_project", async () => {
    const s = await projectJob();
    await prisma.chatThread.update({
      where: { id: s.threadId }, data: { status: 'ARCHIVED', archivedAt: new Date() },
    });

    await refuse(s.jobId, { repo: 'acme/app', feature: 'f' }, 'thread_not_project');

    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it("AC-10: a WORKSPACE thread's SESSION job answers thread_not_project", async () => {
    const s = await seedThreadJobFor(prisma, world, runner, { kind: 'WORKSPACE' });

    await refuse(s.jobId, { repo: 'acme/app', feature: 'f' }, 'thread_not_project');

    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-11: no refusal writes a ThreadWorktree row', async () => {
    const plain = await unfetchableRepo();
    const holder = await projectJob();
    await seedWorktree(holder.threadId, 'f');
    const existing = await projectJob();
    await seedWorktree(existing.threadId, 'f');
    const fresh = await projectJob();
    const viewerJob = await projectJob({ createdById: world.ids.viewer });
    const repoThread = await seedThreadJobFor(prisma, world, runner, { kind: 'REPO' });
    const workspace = await seedThreadJobFor(prisma, world, runner, { kind: 'WORKSPACE' });
    const archived = await projectJob();
    await prisma.chatThread.update({
      where: { id: archived.threadId }, data: { status: 'ARCHIVED', archivedAt: new Date() },
    });

    const refusals: Array<[string, Record<string, unknown>, string]> = [
      [repoThread.jobId, { repo: 'acme/app', feature: 'f' }, 'thread_not_project'],
      [workspace.jobId, { repo: 'acme/app', feature: 'f' }, 'thread_not_project'],
      [archived.jobId, { repo: 'acme/app', feature: 'f' }, 'thread_not_project'],
      [fresh.jobId, { repo: 'acme/ops', feature: 'f' }, 'repo_unknown'],
      [fresh.jobId, { repo: `acme/${plain.name}`, feature: 'f' }, 'repo_not_fetchable'],
      [fresh.jobId, { repo: 'acme/app', feature: 'Bad Feature' }, 'feature_invalid'],
      [fresh.jobId, { repo: 'acme/app', feature: 'f', baseRef: 'main..evil' }, 'baseRef_invalid'],
      [viewerJob.jobId, { repo: 'acme/app', feature: 'f' }, 'forbidden'],
      [existing.jobId, { repo: 'acme/app', feature: 'g' }, 'worktree_exists'],
      [fresh.jobId, { repo: 'acme/app', feature: 'f' }, 'feature_taken'],
    ];
    const before = await prisma.threadWorktree.count();
    expect(before).toBe(3);

    for (const [jobId, body, reason] of refusals) {
      await refuse(jobId, body, reason);
      expect(await prisma.threadWorktree.count()).toBe(before);
    }
    expect(await worktreesOf(fresh.threadId)).toEqual([]);
    expect(await worktreesOf(viewerJob.threadId)).toEqual([]);
    expect(await worktreesOf(workspace.threadId)).toEqual([]);
    expect(await worktreesOf(archived.threadId)).toEqual([]);
  });

  it('AC-12: an authorized ACTIVE PROJECT thread reopening its repository and feature answers created false with the same worktree', async () => {
    const s = await projectJob();
    const existing = await seedWorktree(s.threadId, 'f');
    const vcs = app.get<IVcsConfig>(VCS_CFG);

    const res = await open(s.jobId, { repo: 'acme/app', feature: 'f' }).expect(200);

    expect(data<OpenAnswer>(res)).toEqual({
      ok: true,
      created: false,
      worktree: {
        repoId: world.repoId,
        owner: 'acme',
        name: 'app',
        defaultBranch: 'trunk',
        cloneUrl: cloneUrlFor({ provider: 'github', owner: 'acme', name: 'app' }, vcs),
        feature: 'f',
        baseRef: 'trunk',
        // branch fix B4: the target's forge travels with the worktree, so its own PR step picks gh or glab.
        provider: 'github',
        host: 'https://github.com',
      },
    });
    expect(await worktreesOf(s.threadId)).toEqual([
      expect.objectContaining({ id: existing.id, repoId: world.repoId, feature: 'f', baseRef: 'trunk' }),
    ]);
  });
});
