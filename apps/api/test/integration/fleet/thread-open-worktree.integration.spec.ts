import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-grow-in-place US-009 — the runner's open-worktree route (PG).
 *
 * `POST /api/fleet/runner/jobs/:jobId/thread-worktrees?leaseEpoch=<n>` is a job-scoped runner route (the shape of
 * `runner-tool.controller.ts`): a real runner key proves the lease with `?leaseEpoch=<n>`, and the body names the
 * repository as `owner/name` plus the feature. The route fences like the koda tool route (threads disabled, stale
 * lease, a job that is not a RUNNING THREAD job, a pending THREAD_CLOSE, a turn that is not a SESSION) and then
 * writes one `ThreadWorktree` row for the PROJECT thread, under the repository's row lock so two claims of the same
 * feature serialize.
 *
 * Acceptance setup: FLEET_THREADS_ENABLED=true before boot, project `web` with `acme/app` (default branch `trunk`)
 * and `dev` its developer (who holds `thread.create`). Every seed is a PROJECT thread's RUNNING SESSION job held by
 * the suite's one enrolled runner at lease epoch 1; a worktree row is cleared before each case so the feature `f`
 * of AC-1 can be claimed by every case that expects to create one.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-open-worktree.integration.spec.ts
 */
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma } from '../../../src/generated/prisma/client';
import { FLEET_CFG, IFleetConfig } from '../../../src/config/fleet.config';
import { VCS_CFG, IVcsConfig } from '../../../src/config/vcs.config';
import { cloneUrlFor } from '../../../src/fleet/git-broker/clone-url';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, FleetHttpWorld, enrollRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor, type SeedThreadOptions, type ThreadJobSeed } from '../../helpers/thread-fixtures';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';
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

/** A runner that can host thread worktrees; the route itself only fences the lease. */
const threadCaps = (over: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  ...FLEET_CAPS, threadBackends: { native: ['m1'], acp: [] }, threadWrite: true, threadWorktrees: true, ...over,
});

/** A refusal sentence exactly as `src/i18n/en/<namespace>.json` declares it, with its `{args}` filled in. */
function sentence(key: string, args: Record<string, unknown> = {}): string {
  const [namespace, ...segments] = key.split('.');
  const catalog = JSON.parse(readFileSync(join(__dirname, '../../../src/i18n/en', `${namespace}.json`), 'utf8')) as Record<string, unknown>;
  const value = segments.reduce<unknown>(
    (node, segment) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined),
    catalog,
  );
  expect(typeof value).toBe('string');
  return (value as string).replace(/\{(\w+)\}/g, (placeholder, name: string) => (name in args ? String(args[name]) : placeholder));
}

describeIntegration('fleet runner open-worktree route (PG, US-009)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  const body = data;
  const config = () => app.get<IFleetConfig>(FLEET_CFG);

  /** The route's URL. `null` omits `leaseEpoch`, `undefined` sends the usual 1. */
  const openUrl = (jobId: string, leaseEpoch: string | number | null | undefined = undefined): string => {
    const epoch = leaseEpoch === undefined ? 1 : leaseEpoch;
    const query = epoch === null ? '' : `?leaseEpoch=${epoch}`;
    return `/api/fleet/runner/jobs/${jobId}/thread-worktrees${query}`;
  };

  const open = (
    apiKey: string,
    jobId: string,
    over: { leaseEpoch?: string | number | null; body?: object } = {},
  ) => request(server)
    .post(openUrl(jobId, over.leaseEpoch))
    .set({ Authorization: `Bearer ${apiKey}` })
    .send(over.body ?? { repo: 'acme/app', feature: 'f' });

  /** A PROJECT thread with its RUNNING SESSION job held by the suite's runner at lease epoch 1. */
  const projectJob = (over: SeedThreadOptions = {}): Promise<ThreadJobSeed> =>
    seedThreadJobFor(prisma, world, runner, { kind: 'PROJECT', ...over });

  const worktreesOf = (threadId: string) => prisma.threadWorktree.findMany({ where: { threadId } });

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, `open-worktree-${++seq}`, { capabilities: threadCaps() });
    await prisma.runner.update({
      where: { id: runner.runnerId },
      data: { protocolVersion: 4, enabled: true, lastSeenAt: new Date(), capacity: 1, threadCapacity: 64 },
    });
  }, 60_000);

  beforeEach(async () => {
    // AC-1 opens feature `f` in every case that creates a worktree: the feature claim is per (repository, feature),
    // so a row left by an earlier case would refuse the next one.
    await prisma.threadWorktree.deleteMany({});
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

  it('AC-1: a RUNNING PROJECT SESSION job opens a worktree on acme/app for feature f', async () => {
    const s = await projectJob();

    const res = await open(runner.apiKey, s.jobId).expect(200);

    const answer = body<OpenAnswer>(res);
    expect(answer).toMatchObject({ ok: true, created: true });
    expect((answer as { worktree: ThreadWorktreeAnswer }).worktree).toMatchObject({ owner: 'acme', name: 'app', feature: 'f' });
  });

  it('AC-2: the answered worktree carries the repository identity, its default branch and clone url, with baseRef the default branch', async () => {
    const s = await projectJob();
    const vcs = app.get<IVcsConfig>(VCS_CFG);

    const res = await open(runner.apiKey, s.jobId).expect(200);

    expect((body<OpenAnswer>(res) as { worktree: ThreadWorktreeAnswer }).worktree).toEqual({
      repoId: world.repoId,
      owner: 'acme',
      name: 'app',
      defaultBranch: 'trunk',
      cloneUrl: cloneUrlFor({ provider: 'github', owner: 'acme', name: 'app' }, vcs),
      feature: 'f',
      baseRef: 'trunk',
      // branch fix B4: the answered worktree names its forge, so a publication of it opens its PR on that forge.
      provider: 'github',
      host: 'https://github.com',
    });
  });

  it('AC-3: the opened worktree row carries the feature spec path', async () => {
    const s = await projectJob();

    await open(runner.apiKey, s.jobId).expect(200);

    expect(await worktreesOf(s.threadId)).toEqual([
      expect.objectContaining({ repoId: world.repoId, feature: 'f', baseRef: 'trunk', specPath: '.nax/features/f/spec.md' }),
    ]);
  });

  it('AC-4: repeating the same request answers created false with the same worktree and writes no second row', async () => {
    const s = await projectJob();

    const first = body<OpenAnswer>(await open(runner.apiKey, s.jobId).expect(200));
    const second = await open(runner.apiKey, s.jobId).expect(200);

    expect(second.status).toBe(200);
    expect(body<OpenAnswer>(second)).toEqual({
      ok: true, created: false, worktree: (first as { worktree: ThreadWorktreeAnswer }).worktree,
    });
    expect(await worktreesOf(s.threadId)).toHaveLength(1);
  });

  it('AC-5: a request with baseRef develop stores and answers baseRef develop', async () => {
    const s = await projectJob();

    const res = await open(runner.apiKey, s.jobId, { body: { repo: 'acme/app', feature: 'f', baseRef: 'develop' } }).expect(200);

    expect((body<OpenAnswer>(res) as { worktree: ThreadWorktreeAnswer }).worktree.baseRef).toBe('develop');
    expect(await worktreesOf(s.threadId)).toEqual([expect.objectContaining({ baseRef: 'develop' })]);
  });

  /** worktree-cleanup US-004: a removed row on the repository the request opens, with one stored spec version. */
  const removedWorktree = async (threadId: string, feature = 'f') => {
    const row = await prisma.threadWorktree.create({ data: {
      threadId, repoId: world.repoId, feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md`,
      publishedSha: 'a'.repeat(40), specPublished: true,
      removedAt: new Date('2026-10-17T00:00:00.000Z'), removedReason: 'pr_done',
    } });
    await prisma.threadSpecVersion.create({ data: {
      worktreeId: row.id, version: 1, content: 'draft', sha256: 'b'.repeat(64), bytes: 5,
    } });
    return row;
  };

  it('US-004 AC-6: reopening a removed repository for another feature replaces the row and cascades its spec versions', async () => {
    const s = await projectJob();
    const removed = await removedWorktree(s.threadId);

    const res = await open(runner.apiKey, s.jobId, { body: { repo: 'acme/app', feature: 'other' } }).expect(200);

    expect(body<OpenAnswer>(res)).toMatchObject({ ok: true, created: true, worktree: { repoId: world.repoId, feature: 'other' } });
    const rows = await worktreesOf(s.threadId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      repoId: world.repoId, feature: 'other', baseRef: 'trunk', removedAt: null, removedReason: null,
      publishedSha: null, specPublished: false,
    });
    expect(rows[0]?.id).not.toBe(removed.id);
    expect(await prisma.threadSpecVersion.count({ where: { worktreeId: removed.id } })).toBe(0);
    expect(await prisma.threadSpecVersion.count({ where: { worktreeId: rows[0]?.id } })).toBe(0);
  });

  it('US-004 AC-7: reopening the removed row\'s own feature also answers created true with a fresh row', async () => {
    const s = await projectJob();
    const removed = await removedWorktree(s.threadId, 'f');

    const res = await open(runner.apiKey, s.jobId, { body: { repo: 'acme/app', feature: 'f' } }).expect(200);

    expect(body<OpenAnswer>(res)).toMatchObject({ ok: true, created: true, worktree: { repoId: world.repoId, feature: 'f' } });
    const rows = await worktreesOf(s.threadId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ repoId: world.repoId, feature: 'f', removedAt: null, removedReason: null });
    expect(rows[0]?.id).not.toBe(removed.id);
    expect(await prisma.threadSpecVersion.count({ where: { worktreeId: removed.id } })).toBe(0);
  });

  it.each([['f', 'c'.repeat(64)], ['other', null]])('mock-publish: a reopen for %s keeps what the mock rules read', async (feature, publishedMockSetSha256) => {
    const s = await projectJob();
    const removed = await removedWorktree(s.threadId, 'f');
    await prisma.threadWorktree.update({ where: { id: removed.id }, data: { latestSpecUiImpact: 'changes', publishedMockSetSha256: 'c'.repeat(64) } });

    await open(runner.apiKey, s.jobId, { body: { repo: 'acme/app', feature } }).expect(200);

    const [row] = await prisma.threadWorktree.findMany({ where: { threadId: s.threadId } });
    expect(row).toMatchObject({ feature, removedAt: null, latestSpecUiImpact: 'changes', publishedMockSetSha256, latestSpecSha256: null });
  });

  it('AC-6: a stale leaseEpoch answers 409 fleet.fence and writes no row', async () => {
    const s = await projectJob();

    const res = await open(runner.apiKey, s.jobId, { leaseEpoch: 2 }).expect(409);

    expect(res.body.message).toBe(sentence('fleet.fence.409'));
    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-7: a THREAD job that is ASSIGNED rather than RUNNING answers 409 and writes no row', async () => {
    const s = await projectJob();
    await prisma.fleetJob.update({ where: { id: s.jobId }, data: { state: 'ASSIGNED' } });

    const res = await open(runner.apiKey, s.jobId).expect(409);

    expect(res.body.message).toBe(sentence('fleet.jobState.409', { state: 'ASSIGNED' }));
    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-8: a THREAD job whose turn action is PUBLISH answers 409 and writes no row', async () => {
    const s = await projectJob();
    await prisma.fleetThreadTurn.update({ where: { jobId: s.jobId }, data: { action: 'PUBLISH' } });

    const res = await open(runner.apiKey, s.jobId).expect(409);

    expect(res.body.message).toBe(sentence('threads.sessionTurn.409'));
    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-9: a PLAN job answers 409 fleet.notThreadJob and writes no row', async () => {
    const job = await prisma.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'PLAN', feature: `open-${++seq}`,
        profiles: [], selectorLabels: [], maxCostUsd: new Prisma.Decimal(5), requestedById: world.ids.dev,
        state: 'RUNNING', runnerId: runner.runnerId, leaseEpoch: 1, firstStartedAt: new Date(),
      },
    });

    const res = await open(runner.apiKey, job.id).expect(409);

    expect(res.body.message).toBe(sentence('fleet.notThreadJob.409'));
    expect(await prisma.threadWorktree.count({ where: { repoId: world.repoId, feature: 'f' } })).toBe(0);
  });

  it('AC-10: a pending THREAD_CLOSE command answers 409 threads.closing and writes no row', async () => {
    const s = await projectJob();
    await prisma.fleetCommand.create({
      data: { runnerId: runner.runnerId, jobId: s.jobId, type: 'THREAD_CLOSE', leaseEpoch: 1, payload: { reason: 'closed' } },
    });

    const res = await open(runner.apiKey, s.jobId).expect(409);

    expect(res.body.message).toBe(sentence('threads.closing.409'));
    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('AC-11: two concurrent requests from two PROJECT threads for one feature answer one created and one feature_taken', async () => {
    const [a, b] = await Promise.all([projectJob(), projectJob()]);

    const [ra, rb] = await Promise.all([
      open(runner.apiKey, a.jobId).expect(200),
      open(runner.apiKey, b.jobId).expect(200),
    ]);

    const answers = [body<OpenAnswer>(ra), body<OpenAnswer>(rb)];
    expect(answers.filter((answer) => answer.ok && answer.created === true)).toHaveLength(1);
    expect(answers.filter((answer) => 'reason' in answer && answer.reason === 'feature_taken')).toHaveLength(1);
    expect(await prisma.threadWorktree.count({ where: { repoId: world.repoId, feature: 'f' } })).toBe(1);
  });

  it('AC-12: with threads disabled in the API config the route answers 409 threads.disabled and writes no row', async () => {
    const s = await projectJob();
    config().threadsEnabled = false;
    try {
      const res = await open(runner.apiKey, s.jobId).expect(409);
      expect(res.body.message).toBe(sentence('threads.disabled.409'));
      expect(await worktreesOf(s.threadId)).toEqual([]);
    } finally {
      config().threadsEnabled = true;
    }
  });

  it('a missing leaseEpoch answers 400 threads.input', async () => {
    const s = await projectJob();

    const res = await open(runner.apiKey, s.jobId, { leaseEpoch: null }).expect(400);

    expect(openUrl(s.jobId, null)).not.toContain('leaseEpoch');
    expect(res.body.message).toBe(sentence('threads.input.400', { reason: 'leaseEpoch' }));
  });

  it('a job id that does not exist answers 404 fleet.jobs', async () => {
    const res = await open(runner.apiKey, 'no-such-job').expect(404);

    expect(res.body.message).toBe(sentence('fleet.jobs.404'));
  });

  /**
   * branch fix B1: the claim locks the job row and then the thread row inside its transaction, so a requeue or
   * archive that commits while the request waits is read from the locked rows rather than from a read taken
   * before them. Each case holds the row in an open transaction, starts the request (it blocks on the lock),
   * commits the change and then asserts the request judged the committed state and wrote no worktree.
   */
  const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it('B1: a requeue that commits while the request waits on the job lock answers 409 fleet.fence and writes no row', async () => {
    const s = await projectJob();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let taken!: () => void;
    const locked = new Promise<void>((resolve) => { taken = resolve; });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "FleetJob" WHERE "id" = ${s.jobId} FOR UPDATE`;
      await tx.fleetJob.update({ where: { id: s.jobId }, data: { state: 'QUEUED', leaseEpoch: 2 } });
      taken();
      await held;
    });
    await locked;
    const pending = open(runner.apiKey, s.jobId).then((res) => res);
    await sleepMs(200);
    release();
    await holder;

    const res = await pending;
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(sentence('fleet.fence.409'));
    expect(await worktreesOf(s.threadId)).toEqual([]);
  });

  it('B1: an archive that commits while the request waits on the thread lock answers thread_not_project and writes no row', async () => {
    const s = await projectJob();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let taken!: () => void;
    const locked = new Promise<void>((resolve) => { taken = resolve; });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${s.threadId} FOR UPDATE`;
      await tx.chatThread.update({ where: { id: s.threadId }, data: { status: 'ARCHIVED', archivedAt: new Date() } });
      taken();
      await held;
    });
    await locked;
    const pending = open(runner.apiKey, s.jobId).then((res) => res);
    await sleepMs(200);
    release();
    await holder;

    const res = await pending;
    expect(res.status).toBe(200);
    expect(body<OpenAnswer>(res)).toEqual({ ok: false, reason: 'thread_not_project' });
    expect(await worktreesOf(s.threadId)).toEqual([]);
  });
});
