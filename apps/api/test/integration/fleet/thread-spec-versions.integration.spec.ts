import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-spec-panel-flow US-002 — the runner's spec-version upload route (PG).
 *
 * `POST /api/fleet/runner/jobs/:jobId/thread-spec-versions?leaseEpoch=<n>` is a job-scoped runner route, the shape of
 * the open-worktree route (`thread-open-worktree.integration.spec.ts`): a real runner key proves the lease with
 * `?leaseEpoch=<n>`, and the body names a repository (optionally) plus the spec's content and its SHA-256. The route
 * fences like the open-worktree route (threads disabled, stale lease, a job that is not a RUNNING THREAD job, a
 * turn that is not a SESSION; a pending THREAD_CLOSE is not a fence) and then stores the draft numbered per worktree,
 * answering every domain refusal (`too_large`, `hash_mismatch`, `no_worktree`) as HTTP 200 data.
 *
 * Acceptance setup: FLEET_THREADS_ENABLED=true before boot, project `web` with `acme/app` (default branch `trunk`)
 * and `dev` its developer. Every seed is a PROJECT or REPO thread's RUNNING SESSION job held by the suite's one
 * enrolled runner at lease epoch 1.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-spec-versions.integration.spec.ts
 */
import request from 'supertest';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma } from '../../../src/generated/prisma/client';
import { PrismaThreadSpecVersionRepository } from '../../../src/fleet/threads/prisma-thread-spec-version.repository';
import { FLEET_CFG, IFleetConfig } from '../../../src/config/fleet.config';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, FleetHttpWorld, enrollRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor, type SeedThreadOptions, type ThreadJobSeed } from '../../helpers/thread-fixtures';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 20_000 });
const ENV = ['FLEET_THREADS_ENABLED'] as const;

/** The route's own answer: `{ ok: true, version, created }` or `{ ok: false, reason }`. */
type UploadAnswer = { ok: true; version: number; created: boolean } | { ok: false; reason: string };

/** A runner that can host thread worktrees and upload their spec drafts. */
const threadCaps = (over: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  ...FLEET_CAPS, threadBackends: { native: ['m1'], acp: [] }, threadWrite: true, threadWorktrees: true,
  threadSpecVersions: true, ...over,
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

/** The lowercase hex SHA-256 of a draft's UTF-8 bytes — the digest the route checks the body's `sha256` against. */
const sha = (content: string): string => createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');

describeIntegration('fleet runner spec-version upload route (PG, US-002)', () => {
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
  const uploadUrl = (jobId: string, leaseEpoch: string | number | null | undefined = undefined): string => {
    const epoch = leaseEpoch === undefined ? 1 : leaseEpoch;
    const query = epoch === null ? '' : `?leaseEpoch=${epoch}`;
    return `/api/fleet/runner/jobs/${jobId}/thread-spec-versions${query}`;
  };

  const AC1_BODY = { sha256: sha('abc'), content: 'abc' };

  const upload = (
    apiKey: string,
    jobId: string,
    over: { leaseEpoch?: string | number | null; body?: unknown } = {},
  ) => request(server)
    .post(uploadUrl(jobId, over.leaseEpoch))
    .set({ Authorization: `Bearer ${apiKey}` })
    .send(over.body ?? AC1_BODY);

  /** A PROJECT thread with its RUNNING SESSION job held by the suite's runner at lease epoch 1. */
  const projectJob = (over: SeedThreadOptions = {}): Promise<ThreadJobSeed> =>
    seedThreadJobFor(prisma, world, runner, { kind: 'PROJECT', ...over });

  /** A REPO thread with its RUNNING SESSION job; the fixture also seeds its one worktree on `acme/app`. */
  const repoJob = (over: SeedThreadOptions = {}): Promise<ThreadJobSeed> =>
    seedThreadJobFor(prisma, world, runner, { kind: 'REPO', ...over });

  /** A second (or third) repository of the web project, for the two-worktree and unknown-worktree cases. */
  const addRepo = (name: string) => prisma.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name, defaultBranch: 'trunk',
      githubInstallationId: BigInt(77), createdById: world.ids.root,
    },
  });

  /** One worktree row on a thread, for a PROJECT thread that was seeded with none. */
  const addWorktree = (threadId: string, repoId: string, feature = 'f') => prisma.threadWorktree.create({
    data: { threadId, repoId, feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md` },
  });

  /** A PROJECT thread holding one worktree on `acme/app` — the AC-1 setup. */
  const projectJobWithWorktree = async (over: SeedThreadOptions = {}): Promise<ThreadJobSeed & { worktreeId: string }> => {
    const s = await projectJob(over);
    const worktree = await addWorktree(s.threadId, world.repoId);
    return { ...s, worktreeId: worktree.id };
  };

  const specVersionsOf = (worktreeId: string) => prisma.threadSpecVersion.findMany({ where: { worktreeId } });

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, `spec-versions-${++seq}`, { capabilities: threadCaps() });
    await prisma.runner.update({
      where: { id: runner.runnerId },
      data: { protocolVersion: 4, enabled: true, lastSeenAt: new Date(), capacity: 1, threadCapacity: 64 },
    });
  }, 60_000);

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

  it('AC-1: a RUNNING PROJECT SESSION job with a worktree on r1 stores the draft as version 1', async () => {
    const s = await projectJobWithWorktree();

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: true, version: 1, created: true });
  });

  it('US-004 AC-3: an upload naming a removed worktree answers no_worktree and stores nothing', async () => {
    const s = await projectJobWithWorktree();
    const second = await addRepo('removed-upload');
    const removed = await addWorktree(s.threadId, second.id, 'gone');
    await prisma.threadWorktree.update({
      where: { id: removed.id }, data: { removedAt: new Date('2026-10-17T00:00:00.000Z'), removedReason: 'pr_done' },
    });

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: second.id, ...AC1_BODY } }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: false, reason: 'no_worktree' });
    expect(await specVersionsOf(removed.id)).toEqual([]);
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
    expect((await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } })).latestSpecVersion).toBeNull();
  });

  it('AC-2: the worktree mirrors version 1 and its one ThreadSpecVersion row holds the content', async () => {
    const s = await projectJobWithWorktree();

    await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(200);

    const worktree = await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } });
    expect(worktree.latestSpecVersion).toBe(1);
    expect(worktree.latestSpecSha256).toBe(sha('abc'));
    const rows = await specVersionsOf(s.worktreeId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ version: 1, content: 'abc', sha256: sha('abc'), bytes: 3, jobId: s.jobId });
  });

  it('stores the draft\'s UI impact line on the version and the worktree, and null for a draft without it', async () => {
    const s = await projectJobWithWorktree();
    const draft = (content: string) => ({ body: { repoId: world.repoId, sha256: sha(content), content } });
    const worktreeImpact = async () =>
      (await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } })).latestSpecUiImpact;

    await upload(runner.apiKey, s.jobId, draft('# Spec\n\n- **UI impact:** changes\n')).expect(200);
    expect(await worktreeImpact()).toBe('changes');

    await upload(runner.apiKey, s.jobId, draft('# Spec\n')).expect(200);
    expect(await worktreeImpact()).toBeNull();

    const rows = await prisma.threadSpecVersion.findMany({ where: { worktreeId: s.worktreeId }, orderBy: { version: 'asc' } });
    expect(rows.map((row) => row.uiImpact)).toEqual(['changes', null]);
  });

  it('AC-3: repeating the same draft answers created false and leaves one row', async () => {
    const s = await projectJobWithWorktree();
    const call = { body: { repoId: world.repoId, ...AC1_BODY } };

    await upload(runner.apiKey, s.jobId, call).expect(200);
    const second = await upload(runner.apiKey, s.jobId, call).expect(200);

    expect(body<UploadAnswer>(second)).toEqual({ ok: true, version: 1, created: false });
    expect(await specVersionsOf(s.worktreeId)).toHaveLength(1);
  });

  it('AC-4: a changed draft is numbered version 2', async () => {
    const s = await projectJobWithWorktree();

    await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(200);
    const res = await upload(runner.apiKey, s.jobId, {
      body: { repoId: world.repoId, sha256: sha('abcd'), content: 'abcd' },
    }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: true, version: 2, created: true });
    const rows = await specVersionsOf(s.worktreeId);
    expect(rows.map((row) => [row.version, row.content])).toEqual([[1, 'abc'], [2, 'abcd']]);
    expect((await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } })).latestSpecVersion).toBe(2);
  });

  it('AC-5: a sha256 that is not the content digest answers hash_mismatch and stores nothing', async () => {
    const s = await projectJobWithWorktree();

    const res = await upload(runner.apiKey, s.jobId, {
      body: { repoId: world.repoId, sha256: sha('abcd'), content: 'abc' },
    }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: false, reason: 'hash_mismatch' });
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
    expect((await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } })).latestSpecVersion).toBeNull();
  });

  it('AC-6: a draft of 262145 UTF-8 bytes answers too_large and stores nothing', async () => {
    const s = await projectJobWithWorktree();
    const content = 'a'.repeat(262_145);
    expect(Buffer.byteLength(content, 'utf8')).toBe(262_145);

    const res = await upload(runner.apiKey, s.jobId, {
      body: { repoId: world.repoId, sha256: sha(content), content },
    }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: false, reason: 'too_large' });
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
  });

  it('a draft of exactly 262144 UTF-8 bytes is stored', async () => {
    const s = await projectJobWithWorktree();
    const content = 'a'.repeat(262_144);

    const res = await upload(runner.apiKey, s.jobId, {
      body: { repoId: world.repoId, sha256: sha(content), content },
    }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: true, version: 1, created: true });
    expect((await specVersionsOf(s.worktreeId))[0]).toMatchObject({ version: 1, bytes: 262_144 });
  });

  it('AC-7: a repoId naming a project repository with no worktree on the thread answers no_worktree', async () => {
    const s = await projectJobWithWorktree();
    const otherRepo = await addRepo(`other-${++seq}`);

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: otherRepo.id, ...AC1_BODY } }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: false, reason: 'no_worktree' });
    expect(await prisma.threadSpecVersion.count({ where: { worktreeId: s.worktreeId } })).toBe(0);
  });

  it('AC-8: without repoId a REPO thread stores the draft on its one worktree', async () => {
    const s = await repoJob();
    const worktree = await prisma.threadWorktree.findFirstOrThrow({ where: { threadId: s.threadId } });

    const res = await upload(runner.apiKey, s.jobId, { body: AC1_BODY }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: true, version: 1, created: true });
    expect(await specVersionsOf(worktree.id)).toEqual([
      expect.objectContaining({ worktreeId: worktree.id, version: 1, content: 'abc' }),
    ]);
  });

  it('AC-9: without repoId a PROJECT thread with two worktrees answers no_worktree', async () => {
    const s = await projectJob();
    const second = await addRepo(`second-${++seq}`);
    const first = await addWorktree(s.threadId, world.repoId, 'f');
    await addWorktree(s.threadId, second.id, 'g');

    const res = await upload(runner.apiKey, s.jobId, { body: AC1_BODY }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: false, reason: 'no_worktree' });
    expect(await specVersionsOf(first.id)).toEqual([]);
  });

  it('AC-10: a leaseEpoch that is not the job\'s current lease answers 409 fleet.fence', async () => {
    const s = await projectJobWithWorktree();

    const res = await upload(runner.apiKey, s.jobId, { leaseEpoch: 2, body: { repoId: world.repoId, ...AC1_BODY } }).expect(409);

    expect(res.body.message).toBe(sentence('fleet.fence.409'));
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
  });

  it('AC-11: a THREAD job whose turn action is PUBLISH answers 409 threads.sessionTurn', async () => {
    const s = await projectJobWithWorktree();
    await prisma.fleetThreadTurn.update({ where: { jobId: s.jobId }, data: { action: 'PUBLISH' } });

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(409);

    expect(res.body.message).toBe(sentence('threads.sessionTurn.409'));
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
  });

  it('AC-12: with threads disabled in the API config the route answers 409 threads.disabled', async () => {
    const s = await projectJobWithWorktree();
    config().threadsEnabled = false;
    try {
      const res = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(409);
      expect(res.body.message).toBe(sentence('threads.disabled.409'));
      expect(await specVersionsOf(s.worktreeId)).toEqual([]);
    } finally {
      config().threadsEnabled = true;
    }
  });

  it('two concurrent uploads of the same draft store one version: one created true, one created false', async () => {
    const s = await projectJobWithWorktree();
    const call = { body: { repoId: world.repoId, ...AC1_BODY } };

    const [first, second] = await Promise.all([
      upload(runner.apiKey, s.jobId, call).expect(200),
      upload(runner.apiKey, s.jobId, call).expect(200),
    ]);

    const answers = [body<UploadAnswer>(first), body<UploadAnswer>(second)];
    expect(answers.filter((answer) => answer.ok && answer.created)).toEqual([{ ok: true, version: 1, created: true }]);
    expect(answers.filter((answer) => answer.ok && !answer.created)).toEqual([{ ok: true, version: 1, created: false }]);
    expect(await specVersionsOf(s.worktreeId)).toHaveLength(1);
  });

  it('two concurrent uploads of different drafts are numbered 1 and 2', async () => {
    const s = await projectJobWithWorktree();

    const [first, second] = await Promise.all([
      upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(200),
      upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, sha256: sha('abcd'), content: 'abcd' } }).expect(200),
    ]);

    expect([body<UploadAnswer>(first), body<UploadAnswer>(second)].map((answer) => (answer.ok ? answer.version : null)).sort())
      .toEqual([1, 2]);
    const rows = await specVersionsOf(s.worktreeId);
    expect(rows.map((row) => row.version).sort()).toEqual([1, 2]);
    expect((await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } })).latestSpecVersion).toBe(2);
  });

  it('AC-13: deleting a worktree row deletes the draft rows it held', async () => {
    const s = await projectJobWithWorktree();
    await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(200);
    expect(await specVersionsOf(s.worktreeId)).toHaveLength(1);

    await prisma.threadWorktree.delete({ where: { id: s.worktreeId } });

    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
  });

  /** Uploads the drafts `from`..`to` as distinct contents on one worktree of a PROJECT thread. */
  const uploadDrafts = async (jobId: string, repoId: string, from: number, to: number) => {
    for (let version = from; version <= to; version += 1) {
      const content = `draft ${version}`;
      await upload(runner.apiKey, jobId, { body: { repoId, sha256: sha(content), content } }).expect(200);
    }
  };

  it('US-005 AC-11: after 52 distinct uploads the worktree holds the published version 1 and versions 3 through 52', async () => {
    const s = await projectJobWithWorktree();

    await uploadDrafts(s.jobId, world.repoId, 1, 1);
    // The ingest records version 1's hash as the published spec, as a publish line's `specSha256` would.
    await prisma.threadWorktree.update({ where: { id: s.worktreeId }, data: { publishedSpecSha256: sha('draft 1') } });
    await uploadDrafts(s.jobId, world.repoId, 2, 52);

    const versions = (await specVersionsOf(s.worktreeId)).map((row) => row.version).sort((a, b) => a - b);
    expect(versions).toEqual([1, ...Array.from({ length: 50 }, (_, i) => i + 3)]);
    expect(await specVersionsOf(s.worktreeId)).toHaveLength(51);
    expect((await specVersionsOf(s.worktreeId)).find((row) => row.version === 1)?.sha256).toBe(sha('draft 1'));
    expect((await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } })).latestSpecVersion).toBe(52);
  }, 60_000);

  it('US-005 AC-12: after 51 distinct uploads with no published spec the worktree holds versions 2 through 51', async () => {
    const s = await projectJobWithWorktree();

    await uploadDrafts(s.jobId, world.repoId, 1, 51);

    const versions = (await specVersionsOf(s.worktreeId)).map((row) => row.version).sort((a, b) => a - b);
    expect(versions).toEqual(Array.from({ length: 50 }, (_, i) => i + 2));
    expect(await specVersionsOf(s.worktreeId)).toHaveLength(50);
  }, 60_000);

  it('US-005 AC-13: the spec-version list route answers the retained versions 51 through 2, newest first', async () => {
    const s = await projectJobWithWorktree();
    await uploadDrafts(s.jobId, world.repoId, 1, 51);

    const res = await request(server)
      .get(`/api/projects/web/threads/${s.threadId}/worktrees/${world.repoId}/spec-versions`)
      .set({ Authorization: `Bearer ${world.tokens.dev}` })
      .expect(200);

    const entries = body<Array<{ version: number }>>(res);
    expect(entries.map((entry) => entry.version)).toEqual(Array.from({ length: 50 }, (_, i) => 51 - i));
    expect(entries[0].version).toBe(51);
    expect(entries[entries.length - 1].version).toBe(2);
  }, 60_000);

  it('US-005 (fix round 1): repeated uploads of the published content retain one published version, not every old copy', async () => {
    const s = await projectJobWithWorktree();
    const published = 'the published spec';
    await prisma.threadWorktree.update({ where: { id: s.worktreeId }, data: { publishedSpecSha256: sha(published) } });
    // Odd versions are the published content again (each upload differs from the one before, so each is stored),
    // even versions are distinct drafts. The retired range therefore holds several rows with the published hash.
    for (let version = 1; version <= 55; version += 1) {
      const content = version % 2 === 1 ? published : `draft ${version}`;
      await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, sha256: sha(content), content } }).expect(200);
    }

    const rows = await specVersionsOf(s.worktreeId);
    const versions = rows.map((row) => row.version).sort((a, b) => a - b);
    // Only one published version survives beside the newest 50: the newest copy of the published content (version 5).
    expect(versions).toEqual(Array.from({ length: 51 }, (_, i) => i + 5));
    expect(rows).toHaveLength(51);
    expect(rows.find((row) => row.version === 5)?.sha256).toBe(sha(published));
  }, 60_000);

  it('AC-15: a THREAD job that is ASSIGNED rather than RUNNING answers 409 fleet.jobState', async () => {
    const s = await projectJobWithWorktree();
    await prisma.fleetJob.update({ where: { id: s.jobId }, data: { state: 'ASSIGNED' } });

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(409);

    expect(res.body.message).toBe(sentence('fleet.jobState.409', { state: 'ASSIGNED' }));
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
  });

  it('AC-15: a PLAN job answers 409 fleet.notThreadJob', async () => {
    const job = await prisma.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'PLAN', feature: `spec-${++seq}`,
        profiles: [], selectorLabels: [], maxCostUsd: new Prisma.Decimal(5), requestedById: world.ids.dev,
        state: 'RUNNING', runnerId: runner.runnerId, leaseEpoch: 1, firstStartedAt: new Date(),
      },
    });

    const res = await upload(runner.apiKey, job.id, { body: AC1_BODY }).expect(409);

    expect(res.body.message).toBe(sentence('fleet.notThreadJob.409'));
  });

  it('AC-16 (R-M3): a pending, unapplied THREAD_CLOSE does not refuse the final draft; a job that left RUNNING still does', async () => {
    const s = await projectJobWithWorktree();
    await prisma.fleetCommand.create({
      data: { runnerId: runner.runnerId, jobId: s.jobId, type: 'THREAD_CLOSE', leaseEpoch: 1, payload: { reason: 'closed' } },
    });

    const admitted = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(200);

    expect(body<UploadAnswer>(admitted)).toEqual({ ok: true, version: 1, created: true });
    expect(await specVersionsOf(s.worktreeId)).toHaveLength(1);

    await prisma.fleetJob.update({ where: { id: s.jobId }, data: { state: 'UPLOADING' } });
    const late = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, sha256: sha('abcd'), content: 'abcd' } }).expect(409);

    expect(late.body.message).toBe(sentence('fleet.jobState.409', { state: 'UPLOADING' }));
    expect(await specVersionsOf(s.worktreeId)).toHaveLength(1);
  });

  it('AC-17: a turn whose action is DISCARD answers 409 threads.sessionTurn', async () => {
    const s = await projectJobWithWorktree();
    await prisma.fleetThreadTurn.update({ where: { jobId: s.jobId }, data: { action: 'DISCARD' } });

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(409);

    expect(res.body.message).toBe(sentence('threads.sessionTurn.409'));
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
  });

  it('a missing leaseEpoch answers 400 threads.input', async () => {
    const s = await projectJobWithWorktree();

    const res = await upload(runner.apiKey, s.jobId, { leaseEpoch: null, body: { repoId: world.repoId, ...AC1_BODY } }).expect(400);

    expect(uploadUrl(s.jobId, null)).not.toContain('leaseEpoch');
    expect(res.body.message).toBe(sentence('threads.input.400', { reason: 'leaseEpoch' }));
  });

  it('a body without content answers 400 threads.input', async () => {
    const s = await projectJobWithWorktree();

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, sha256: sha('abc') } }).expect(400);

    expect(res.body.message).toBe(sentence('threads.input.400', { reason: 'content' }));
  });

  it('branch fix B7: a correctly hashed draft holding a NUL answers 400 threads.input and stores nothing', async () => {
    const s = await projectJobWithWorktree();
    const content = 'a\0b';

    const res = await upload(runner.apiKey, s.jobId, {
      body: { repoId: world.repoId, sha256: sha(content), content },
    }).expect(400);

    expect(res.body.message).toBe(sentence('threads.input.400', { reason: 'content' }));
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
    expect((await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } })).latestSpecVersion).toBeNull();
  });

  it('branch fix B7: a correctly hashed draft holding an unpaired surrogate answers 400 threads.input and stores nothing', async () => {
    const s = await projectJobWithWorktree();
    const content = `a${String.fromCharCode(0xd800)}b`;

    const res = await upload(runner.apiKey, s.jobId, {
      body: { repoId: world.repoId, sha256: sha(content), content },
    }).expect(400);

    expect(res.body.message).toBe(sentence('threads.input.400', { reason: 'content' }));
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
  });

  it('a job id that does not exist answers 404 fleet.jobs', async () => {
    const res = await upload(runner.apiKey, 'no-such-job').expect(404);

    expect(res.body.message).toBe(sentence('fleet.jobs.404'));
  });

  it('an empty repoId answers 400 threads.input', async () => {
    const s = await projectJobWithWorktree();

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: '', ...AC1_BODY } }).expect(400);

    expect(res.body.message).toBe(sentence('threads.input.400', { reason: 'repoId' }));
  });

  /** US-002: a body carrying `refused` is the runner's report that it could not upload the spec file. */
  const report = (refused: unknown) => ({ refused });

  it('US-002 AC-1: a report on a thread with one live worktree answers ok and stores the refusal on it', async () => {
    const s = await projectJobWithWorktree();

    const res = await upload(runner.apiKey, s.jobId, {
      body: report({ reason: 'too_large', bytes: 300_000 }),
    }).expect(200);

    expect(body(res)).toEqual({ ok: true });
    const worktree = await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } });
    expect(worktree.specRefusalReason).toBe('too_large');
    expect(worktree.specRefusalBytes).toBe(300_000);
    expect(worktree.specRefusedAt).not.toBeNull();
    expect(worktree.latestSpecVersion).toBeNull();
    expect(await specVersionsOf(s.worktreeId)).toEqual([]);
  });

  it('US-002 AC-2: the repository records the refusal columns and its own timestamp on the worktree', async () => {
    const s = await projectJobWithWorktree();
    const repo = new PrismaThreadSpecVersionRepository(app.get(TRANSACTION_MANAGER), app.get(PrismaService));

    await withTestActor({ type: 'RUNNER', id: runner.runnerId }, async () =>
      await app.get<ITransactionManager>(TRANSACTION_MANAGER).run(async () =>
        await repo.setRefusal(s.worktreeId, { reason: 'too_large', bytes: 300_000 })));

    const worktree = await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } });
    expect(worktree.specRefusalReason).toBe('too_large');
    expect(worktree.specRefusalBytes).toBe(300_000);
    expect(worktree.specRefusedAt).toBeInstanceOf(Date);
  });

  it('US-002 AC-15: an accepted upload clears the refusal a report stored before it', async () => {
    const s = await projectJobWithWorktree();

    await upload(runner.apiKey, s.jobId, { body: report({ reason: 'not_text', bytes: 12 }) }).expect(200);
    const refused = await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } });
    expect(refused.specRefusalReason).toBe('not_text');
    expect(refused.specRefusalBytes).toBe(12);

    const res = await upload(runner.apiKey, s.jobId, { body: { repoId: world.repoId, ...AC1_BODY } }).expect(200);

    expect(body<UploadAnswer>(res)).toEqual({ ok: true, version: 1, created: true });
    const worktree = await prisma.threadWorktree.findUniqueOrThrow({ where: { id: s.worktreeId } });
    expect(worktree.specRefusalReason).toBeNull();
    expect(worktree.specRefusalBytes).toBeNull();
    expect(worktree.specRefusedAt).toBeNull();
  });
});
