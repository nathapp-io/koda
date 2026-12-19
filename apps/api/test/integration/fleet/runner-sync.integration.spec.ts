import { canRunDbTests } from '../../helpers/test-environment';
/* eslint-disable @typescript-eslint/no-non-null-assertion -- the brief's test code asserts presence with toBeDefined and then uses ! */
/**
 * Fleet S1 slice 2 — POST /fleet/runner/sync: delivery, events, dedup, fence (PG).
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/runner-sync.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, insertRunner, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import type { SyncRequest, SyncResponse } from '../../../src/fleet/common/protocol';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('runner sync (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const saved = process.env.FLEET_SYNC_WAIT_MS;

  const sync = async (over: Partial<SyncRequest> = {}, key = runner.apiKey) =>
    data<SyncResponse & { archivedThreadIds: string[] }>(await request(server).post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${key}` }).send(syncBody(over)).expect(200));
  const threadInput = async (feature: string) => {
    const thread = await prisma.chatThread.create({ data: {
      projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature, title: feature,
      createdById: world.ids.dev, backend: { kind: 'native' }, skills: [], specPath: `.nax/features/${feature}/spec.md`, runnerId: runner.runnerId,
    } });
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
      runnerId: runner.runnerId, state: 'RUNNING', leaseEpoch: 9,
    } });
    const message = await prisma.chatMessage.create({ data: {
      threadId: thread.id, seq: 1, role: 'user', authorUserId: world.ids.dev, content: 'hello', status: 'pending',
    } });
    const command = await prisma.fleetCommand.create({ data: {
      runnerId: runner.runnerId, jobId: job.id, type: 'THREAD_INPUT', leaseEpoch: 9,
      payload: { messageId: message.id, text: 'hello' },
    } });
    return { thread, job, message, command };
  };
  const dispatch = async (feature: string) =>
    data<{ job: { id: string; state: string; leaseEpoch: number } }>(
      await request(server).post('/api/projects/web/fleet/jobs').set({ Authorization: `Bearer ${world.tokens.dev}` })
        .send({ repoId: world.repoId, command: 'RUN', maxCostUsd: 5, feature }).expect(201),
    ).job;
  const job = (id: string) => prisma.fleetJob.findUniqueOrThrow({ where: { id } });
  const ev = (seq: number, type: string, payload: object) => ({ seq, type: type as 'log', payload: payload as never });

  beforeAll(async () => {
    process.env.FLEET_SYNC_WAIT_MS = '0';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'box-1');
  });
  afterAll(async () => {
    await app.close();
    if (saved === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = saved;
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('answers 426 for another protocol version, 400 for garbage, 401 for a user token', async () => {
    const post = (body: unknown, token = runner.apiKey) => request(server).post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${token}` }).send(body as object);
    await post({ ...syncBody(), protocolVersion: 99 }).expect(426);
    await post({ ...syncBody(), freeSlots: -1 }).expect(400);
    await post(syncBody(), world.tokens.root).expect(401);
  });

  it('re-sends an ASSIGN until it is acked, then applies events in order and dedups resends', async () => {
    const j = await dispatch('ev');
    expect(j.state).toBe('ASSIGNED');
    const first = await sync();
    const assign = first.commands.find((c) => c.jobId === j.id && c.type === 'ASSIGN');
    expect(assign).toBeDefined();
    expect((await sync()).commands.map((c) => c.commandId)).toContain(assign?.commandId);

    const events = [
      ev(1, 'state', { to: 'RUNNING' }),
      ev(2, 'snapshot', { naxRunId: 'run-1', costSpentUsd: '0.5', currentStoryId: 'US-001', progress: { done: 1 } }),
      ev(3, 'log', { stream: 'run', text: 'hello' }),
    ];
    const res = await sync({ commandAcks: [{ commandId: assign!.commandId, leaseEpoch: j.leaseEpoch, result: 'ok' }], jobs: [{ jobId: j.id, leaseEpoch: j.leaseEpoch, events }] });
    expect(res.jobAcks).toEqual([{ jobId: j.id, ackedSeq: 3 }]);
    expect(res.commands.map((c) => c.commandId)).not.toContain(assign!.commandId);
    expect(await job(j.id)).toEqual(expect.objectContaining({ state: 'RUNNING', naxRunId: 'run-1', currentStoryId: 'US-001' }));
    expect((await job(j.id)).costSpentUsd.toString()).toBe('0.5');

    const count = await prisma.fleetJobEvent.count({ where: { jobId: j.id } });
    expect((await sync({ jobs: [{ jobId: j.id, leaseEpoch: j.leaseEpoch, events }] })).jobAcks).toEqual([{ jobId: j.id, ackedSeq: 3 }]);
    expect(await prisma.fleetJobEvent.count({ where: { jobId: j.id } })).toBe(count);
  });

  it('stores events above a gap but acks and applies only the contiguous prefix', async () => {
    const running = await prisma.fleetJob.findFirstOrThrow({ where: { feature: 'ev' } });
    const e = { jobId: running.id, leaseEpoch: running.leaseEpoch };
    expect((await sync({ jobs: [{ ...e, events: [ev(5, 'state', { to: 'UPLOADING' })] }] })).jobAcks).toEqual([{ jobId: running.id, ackedSeq: 3 }]);
    expect((await job(running.id)).state).toBe('RUNNING');
    expect((await sync({ jobs: [{ ...e, events: [ev(4, 'log', { stream: 'run', text: 'gap' })] }] })).jobAcks).toEqual([{ jobId: running.id, ackedSeq: 5 }]);
    expect((await job(running.id)).state).toBe('UPLOADING');
  });

  it('rejects a resent seq with a different payload without advancing or storing', async () => {
    const running = await prisma.fleetJob.findFirstOrThrow({ where: { feature: 'ev' } });
    const before = await prisma.fleetJobEvent.count({ where: { jobId: running.id } });
    const res = await sync({ jobs: [{ jobId: running.id, leaseEpoch: running.leaseEpoch, events: [ev(3, 'log', { stream: 'run', text: 'changed' }), ev(6, 'log', { stream: 'run', text: 'new' })] }] });
    expect(res.jobAcks).toEqual([{ jobId: running.id, ackedSeq: 5 }]);
    expect(await prisma.fleetJobEvent.count({ where: { jobId: running.id } })).toBe(before);
  });

  it('stores but does not apply a transition outside the table, and records why', async () => {
    const j = await prisma.fleetJob.findFirstOrThrow({ where: { feature: 'ev' } });
    const res = await sync({ jobs: [{ jobId: j.id, leaseEpoch: j.leaseEpoch, events: [ev(6, 'state', { to: 'QUEUED' })] }] });
    expect(res.jobAcks).toEqual([{ jobId: j.id, ackedSeq: 6 }]);
    expect((await job(j.id)).state).toBe('UPLOADING');
    expect(await prisma.fleetActivity.count({ where: { jobId: j.id, action: 'job.event_rejected' } })).toBe(1);
  });

  it('fences a stale epoch: nothing stored, no ack, exactly one ABANDON across repeated syncs (review focus 1)', async () => {
    const j = await prisma.fleetJob.findFirstOrThrow({ where: { feature: 'ev' } });
    await prisma.fleetJob.update({ where: { id: j.id }, data: { leaseEpoch: j.leaseEpoch + 1 } }); // as if requeued elsewhere
    const before = await prisma.fleetJobEvent.count({ where: { jobId: j.id } });
    const stale = { jobs: [{ jobId: j.id, leaseEpoch: j.leaseEpoch, events: [ev(7, 'log', { stream: 'run', text: 'late' })] }] };
    const r1 = await sync(stale);
    const r2 = await sync(stale);
    expect(r1.jobAcks).toEqual([]);
    expect(r2.commands.filter((c) => c.type === 'ABANDON' && c.jobId === j.id)).toHaveLength(1);
    expect(await prisma.fleetCommand.count({ where: { jobId: j.id, type: 'ABANDON' } })).toBe(1);
    expect(await prisma.fleetJobEvent.count({ where: { jobId: j.id } })).toBe(before);
  });

  it('stores NUL-bearing strings with a replacement character instead of failing the sync (review M2)', async () => {
    const j = await prisma.fleetJob.findFirstOrThrow({ where: { feature: 'ev' } });
    await prisma.fleetJob.update({ where: { id: j.id }, data: { leaseEpoch: j.leaseEpoch - 1 } }); // undo the stale-epoch test's bump
    const held = await job(j.id);
    const res = await sync({ jobs: [{ jobId: j.id, leaseEpoch: held.leaseEpoch, events: [
      ev(7, 'log', { stream: 'run', text: 'nul\u0000here' }), ev(8, 'snapshot', { resultBranch: 'feat\u0000x' }),
    ] }] });
    expect(res.jobAcks).toEqual([{ jobId: j.id, ackedSeq: 8 }]);
    expect((await job(j.id)).resultBranch).toBe('feat\uFFFDx');
  });

  it('reports unknown job ids and stores new capabilities', async () => {
    const res = await sync({ jobs: [{ jobId: 'no-such-job', leaseEpoch: 1, events: [] }] });
    expect(res.unknownJobIds).toEqual(['no-such-job']);
    const caps = { ...(await prisma.runner.findUniqueOrThrow({ where: { id: runner.runnerId } })).capabilities as object, sandbox: { available: false, probedAt: '2026-10-02T00:00:00.000Z' } };
    await sync({ capabilities: caps as never });
    expect(((await prisma.runner.findUniqueOrThrow({ where: { id: runner.runnerId } })).capabilities as { sandbox: { available: boolean } }).sandbox.available).toBe(false);
  });

  it('fills free slots on sync, but never for a disabled runner', async () => {
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { enabled: false } });
    const j = await dispatch('fill');
    expect(j.state).toBe('QUEUED');
    expect((await sync({ freeSlots: 1 })).commands.filter((c) => c.jobId === j.id)).toEqual([]);
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { enabled: true } });
    await prisma.fleetJob.updateMany({ where: { runnerId: runner.runnerId, state: { in: ['ASSIGNED', 'RUNNING', 'UPLOADING'] } }, data: { state: 'FAILED' } });
    expect((await sync({ freeSlots: 1 })).commands.filter((c) => c.jobId === j.id && c.type === 'ASSIGN')).toHaveLength(1);
  });

  it('US-007 AC11: sync returns only archived thread ids assigned to this runner', async () => {
    const thread = (feature: string, status: string, runnerId: string) => prisma.chatThread.create({ data: {
      projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature, title: feature,
      createdById: world.ids.dev, backend: { kind: 'native' }, skills: [], specPath: `.nax/features/${feature}/spec.md`,
      status, runnerId, archivedAt: status === 'ARCHIVED' ? new Date() : null,
    } });
    const t1 = await thread('archived-for-runner', 'ARCHIVED', runner.runnerId);
    await thread('active-for-runner', 'ACTIVE', runner.runnerId);
    const otherRunner = await insertRunner(prisma);
    await thread('archived-elsewhere', 'ARCHIVED', otherRunner.id);
    expect((await sync()).archivedThreadIds).toEqual([t1.id]);
  });

  it('US-007 AC12: rejected THREAD_INPUT ack errors its message with the runner detail', async () => {
    const { command, message } = await threadInput('thread-input-rejected');
    await sync({ commandAcks: [{ commandId: command.id, leaseEpoch: 9, result: 'rejected', detail: 'stale_input' }] });
    expect(await prisma.chatMessage.findUniqueOrThrow({ where: { id: message.id } })).toEqual(expect.objectContaining({
      status: 'errored', errorReason: 'stale_input',
    }));
  });

  it('US-007 AC13: successful THREAD_INPUT ack replaces its payload with the message id', async () => {
    const { command, message } = await threadInput('thread-input-acked');
    await sync({ commandAcks: [{ commandId: command.id, leaseEpoch: 9, result: 'ok' }] });
    expect((await prisma.fleetCommand.findUniqueOrThrow({ where: { id: command.id } })).payload).toEqual({ messageId: message.id });
  });

  it('mirrors postRun from snapshots: present replaces, absent and all-invalid leave it (S2b (j) D428)', async () => {
    await prisma.fleetJob.updateMany({ where: { runnerId: runner.runnerId, state: { in: ['ASSIGNED', 'RUNNING', 'UPLOADING'] } }, data: { state: 'FAILED' } });
    const j = await dispatch('post-run');
    expect(j.state).toBe('ASSIGNED');
    const first = await sync();
    const assign = first.commands.find((c) => c.jobId === j.id && c.type === 'ASSIGN');
    expect(assign).toBeDefined();
    const e = { jobId: j.id, leaseEpoch: j.leaseEpoch };
    await sync({
      commandAcks: [{ commandId: assign!.commandId, leaseEpoch: j.leaseEpoch, result: 'ok' }],
      jobs: [{ ...e, events: [ev(1, 'state', { to: 'RUNNING' }), ev(2, 'snapshot', { postRun: { acceptance: 'running', regression: 'not-run' } })] }],
    });
    expect((await job(j.id)).postRun).toEqual({ acceptance: 'running', regression: 'not-run' });

    // absent: unchanged
    await sync({ jobs: [{ ...e, events: [ev(3, 'snapshot', { currentPhase: 'review' })] }] });
    expect(await job(j.id)).toEqual(expect.objectContaining({ currentPhase: 'review', postRun: { acceptance: 'running', regression: 'not-run' } }));

    // all-invalid: unchanged, the rest of the snapshot still applies
    const res = await sync({ jobs: [{ ...e, events: [ev(4, 'snapshot', { costSpentUsd: '0.25', postRun: { acceptance: 'x'.repeat(40) } })] }] });
    expect(res.jobAcks).toEqual([{ jobId: j.id, ackedSeq: 4 }]);
    const after = await job(j.id);
    expect(after.postRun).toEqual({ acceptance: 'running', regression: 'not-run' });
    expect(after.costSpentUsd.toString()).toBe('0.25');

    // present: replaces (no merge)
    await sync({ jobs: [{ ...e, events: [ev(5, 'snapshot', { postRun: { finish: 'passed' } })] }] });
    expect((await job(j.id)).postRun).toEqual({ finish: 'passed' });
  });

  it('US-003 AC-7/AC-8: stores the workflow step of a RUNNING job and replaces it on a later snapshot', async () => {
    await prisma.fleetJob.updateMany({ where: { runnerId: runner.runnerId, state: { in: ['ASSIGNED', 'RUNNING', 'UPLOADING'] } }, data: { state: 'FAILED' } });
    const j = await dispatch('post-run-workflow');
    const first = await sync();
    const assign = first.commands.find((c) => c.jobId === j.id && c.type === 'ASSIGN');
    expect(assign).toBeDefined();
    const e = { jobId: j.id, leaseEpoch: j.leaseEpoch };

    await sync({
      commandAcks: [{ commandId: assign!.commandId, leaseEpoch: j.leaseEpoch, result: 'ok' }],
      jobs: [{ ...e, events: [ev(1, 'state', { to: 'RUNNING' }), ev(2, 'snapshot', { postRun: { acceptance: 'running', workflowStep: 'branch-review' } })] }],
    });
    expect(await job(j.id)).toEqual(expect.objectContaining({ state: 'RUNNING' }));
    expect((await job(j.id)).postRun).toEqual({ acceptance: 'running', workflowStep: 'branch-review' });

    // present: the whole postRun is replaced, workflowStep included
    await sync({ jobs: [{ ...e, events: [ev(3, 'snapshot', { postRun: { acceptance: 'passed', workflowStep: 'publish' } })] }] });
    expect((await job(j.id)).postRun).toEqual({ acceptance: 'passed', workflowStep: 'publish' });
  });

  it('US-004 AC-7: stores a FIX job snapshot fixOutcome next to its 40-hex resultSha, and GET serves it', async () => {
    await prisma.fleetJob.updateMany({ where: { runnerId: runner.runnerId, state: { in: ['ASSIGNED', 'RUNNING', 'UPLOADING'] } }, data: { state: 'FAILED' } });
    const fixJob = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'main', command: 'FIX', feature: 'review-pr-7',
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev,
      runnerId: runner.runnerId, state: 'RUNNING', leaseEpoch: 4, startedAt: new Date(),
    } });
    const sha40 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const e = { jobId: fixJob.id, leaseEpoch: fixJob.leaseEpoch };

    const res = await sync({ jobs: [{ ...e, events: [ev(1, 'snapshot', { fixOutcome: 'pushed', resultSha: sha40, fixReady: { markedReady: true } })] }] });
    expect(res.jobAcks).toEqual([{ jobId: fixJob.id, ackedSeq: 1 }]);
    expect(await job(fixJob.id)).toEqual(expect.objectContaining({ state: 'RUNNING', fixOutcome: 'pushed', resultSha: sha40, fixReady: { markedReady: true } }));

    const dto = data<Record<string, unknown>>(
      await request(server).get(`/api/projects/web/fleet/jobs/${fixJob.id}`).set({ Authorization: `Bearer ${world.tokens.dev}` }).expect(200),
    );
    expect(dto).toEqual(expect.objectContaining({ id: fixJob.id, command: 'FIX', fixOutcome: 'pushed', resultSha: sha40, fixReady: { markedReady: true } }));

    const runJob = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'main', command: 'RUN', feature: 'fix-ready-run-null',
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev,
    } });
    const runDto = data<Record<string, unknown>>(
      await request(server).get(`/api/projects/web/fleet/jobs/${runJob.id}`).set({ Authorization: `Bearer ${world.tokens.dev}` }).expect(200),
    );
    expect(runDto).toEqual(expect.objectContaining({ id: runJob.id, command: 'RUN', fixReady: null }));

    // An unknown value is dropped: the stored outcome is left alone, and the rest of the snapshot still applies.
    await sync({ jobs: [{ ...e, events: [ev(2, 'snapshot', { fixOutcome: 'done', currentPhase: 'fix' })] }] });
    expect(await job(fixJob.id)).toEqual(expect.objectContaining({ fixOutcome: 'pushed', currentPhase: 'fix' }));

    // The other outcome the runner may report replaces it.
    await sync({ jobs: [{ ...e, events: [ev(3, 'snapshot', { fixOutcome: 'nothing' })] }] });
    expect((await job(fixJob.id)).fixOutcome).toBe('nothing');
  });

  describe('worktree-cleanup US-003: done worktrees and the housekeeping report', () => {
    let cleaner: { runnerId: string; apiKey: string };
    let otherRunnerId: string;
    let seq = 0;

    /** A sync from the runner whose stored capabilities include `worktreeCleanup: true`; its body names none. */
    const cleanSync = async (over: Partial<SyncRequest> = {}) =>
      data<SyncResponse>(await postSync(syncBody(over), cleaner.apiKey).expect(200));
    const postSync = (body: unknown, key = cleaner.apiKey) =>
      request(server).post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${key}` }).send(body as object);

    interface WorktreeSeed {
      threadId?: string; feature?: string; prState?: string | null; prHeadSha?: string | null; removedAt?: Date | null;
      writtenPaths?: string[]; runnerId?: string; kind?: string; status?: string;
    }

    /** A thread with one worktree row on the world repo, pinned to `cleaner` unless told otherwise. */
    const seedWorktree = async (over: WorktreeSeed = {}) => {
      const feature = over.feature ?? `wt-u3-${++seq}`;
      const kind = over.kind ?? 'PROJECT';
      const thread = await prisma.chatThread.create({ data: {
        ...(over.threadId !== undefined ? { id: over.threadId } : {}),
        projectId: world.projectId, kind, repoId: kind === 'REPO' ? world.repoId : null, baseRef: 'trunk', feature,
        title: feature, createdById: world.ids.dev, backend: { kind: 'native' }, skills: [],
        specPath: `.nax/features/${feature}/spec.md`, runnerId: over.runnerId ?? cleaner.runnerId,
        ...(over.status ? { status: over.status, ...(over.status === 'ARCHIVED' ? { archivedAt: new Date() } : {}) } : {}),
      } });
      const worktree = await prisma.threadWorktree.create({ data: {
        threadId: thread.id, repoId: world.repoId, feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md`,
        ...(over.prState !== undefined ? { prState: over.prState } : {}),
        ...(over.prHeadSha !== undefined ? { prHeadSha: over.prHeadSha } : {}),
        ...(over.removedAt !== undefined ? { removedAt: over.removedAt } : {}),
        ...(over.writtenPaths !== undefined ? { writtenPaths: over.writtenPaths } : {}),
      } });
      return { thread, worktree, feature };
    };
    const rowOf = (id: string) => prisma.threadWorktree.findUniqueOrThrow({ where: { id } });
    /** The done-tracked entries one sync answered for one thread. */
    const listed = (res: SyncResponse, threadId: string) => (res.doneWorktrees ?? []).filter((w) => w.threadId === threadId);

    beforeAll(async () => {
      cleaner = await enrollRunner(server, world.tokens.root, 'box-cleanup', { capabilities: { ...FLEET_CAPS, worktreeCleanup: true } });
      otherRunnerId = (await insertRunner(prisma)).id;
    });

    it('AC-2: lists a merged worktree of an ACTIVE PROJECT thread pinned to the runner, with its headSha', async () => {
      const { thread, feature } = await seedWorktree({ prState: 'merged', prHeadSha: 'abc' });
      expect(listed(await cleanSync(), thread.id)).toEqual([
        { threadId: thread.id, repoId: world.repoId, feature, headSha: 'abc' },
      ]);
    });

    it('D-2: revalidates a retained offer after a new PR or live flow revokes it', async () => {
      const { thread, worktree, feature } = await seedWorktree({ prState: 'merged', prHeadSha: 'abc' });
      const offer = listed(await cleanSync(), thread.id)[0];
      expect(offer).toBeDefined();
      const postCheck = (key = cleaner.apiKey, body: unknown = offer) =>
        request(server).post('/api/fleet/runner/worktrees/check-done')
          .set({ Authorization: `Bearer ${key}` }).send(body as object);
      const check = async (key = cleaner.apiKey, body: unknown = offer) =>
        data<{ eligible: boolean }>(await postCheck(key, body).expect(200));
      expect(await check()).toEqual({ eligible: true });
      expect(await check(runner.apiKey)).toEqual({ eligible: false });
      expect(await check(cleaner.apiKey, { ...offer, feature: 'other' })).toEqual({ eligible: false });
      expect(await check(cleaner.apiKey, { ...offer, headSha: 'def' })).toEqual({ eligible: false });
      await postCheck(world.tokens.root).expect(401);
      await postCheck(cleaner.apiKey, { threadId: thread.id }).expect(400);

      await prisma.threadWorktree.update({ where: { id: worktree.id }, data: { prNumber: 99, prState: 'open', prHeadSha: null } });
      expect(listed(await cleanSync(), thread.id)).toEqual([]);
      expect(await check()).toEqual({ eligible: false });
      await prisma.threadWorktree.update({ where: { id: worktree.id }, data: { prState: 'merged', prHeadSha: 'abc' } });
      const flow = await prisma.fleetFlow.create({ data: {
        projectId: world.projectId, repoId: world.repoId, threadId: thread.id, entry: 'THREAD', createdByType: 'USER',
        createdById: world.ids.dev, branch: `feat/${feature}`, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40),
        reviewerRole: 'native:m1', supervisorRole: 'native:m1', costCapUsd: 5, state: 'RUNNING',
      } });
      expect(listed(await cleanSync(), thread.id)).toEqual([]);
      expect(await check()).toEqual({ eligible: false });
      await prisma.fleetFlow.update({ where: { id: flow.id }, data: { state: 'COMPLETED' } });
      expect(await check()).toEqual({ eligible: true });
      await prisma.threadWorktree.update({ where: { id: worktree.id }, data: { removedAt: new Date() } });
      expect(await check()).toEqual({ eligible: false });
    });

    it('AC-3: lists a closed worktree whose row has no prHeadSha, without a headSha', async () => {
      const { thread, feature } = await seedWorktree({ prState: 'closed', prHeadSha: null });
      const entries = listed(await cleanSync(), thread.id);
      expect(entries).toEqual([{ threadId: thread.id, repoId: world.repoId, feature }]);
      expect(entries[0]).not.toHaveProperty('headSha');
    });

    it('AC-4: does not list a worktree whose PR is still open', async () => {
      const { thread } = await seedWorktree({ prState: 'open', prHeadSha: 'abc' });
      // Positive control in the same answer: the query does list a merged worktree, so the empty list above means
      // the open PR was judged, not that nothing is listed at all.
      const merged = await seedWorktree({ prState: 'merged', prHeadSha: 'abc' });
      const res = await cleanSync();
      expect(listed(res, thread.id)).toEqual([]);
      expect(listed(res, merged.thread.id)).toHaveLength(1);
    });

    it('AC-5: does not list a merged worktree on a thread pinned to another runner', async () => {
      const { thread } = await seedWorktree({ prState: 'merged', prHeadSha: 'abc', runnerId: otherRunnerId });
      // Positive control: this runner's own merged worktree is listed in the same answer.
      const own = await seedWorktree({ prState: 'merged', prHeadSha: 'abc' });
      const res = await cleanSync();
      expect(listed(res, thread.id)).toEqual([]);
      expect(listed(res, own.thread.id)).toHaveLength(1);
    });

    it('AC-6: hides a worktree while a FleetFlow is live on its (thread, repo), and lists it once that flow is COMPLETED', async () => {
      const { thread, feature } = await seedWorktree({ prState: 'merged', prHeadSha: 'abc' });
      const flow = await prisma.fleetFlow.create({ data: {
        projectId: world.projectId, repoId: world.repoId, threadId: thread.id, entry: 'THREAD', createdByType: 'USER',
        createdById: world.ids.dev, branch: `feat/${feature}`, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40),
        reviewerRole: 'native:m1', supervisorRole: 'native:m1', costCapUsd: 5, state: 'RUNNING',
      } });
      expect(listed(await cleanSync(), thread.id)).toEqual([]);

      await prisma.fleetFlow.update({ where: { id: flow.id }, data: { state: 'COMPLETED' } });
      expect(listed(await cleanSync(), thread.id)).toEqual([
        { threadId: thread.id, repoId: world.repoId, feature, headSha: 'abc' },
      ]);
    });

    it('AC-7: does not list a merged worktree whose row is already marked removed', async () => {
      const { thread } = await seedWorktree({ prState: 'merged', prHeadSha: 'abc', removedAt: new Date('2027-01-01T00:00:00.000Z') });
      // Positive control: a still-held merged worktree is listed in the same answer.
      const held = await seedWorktree({ prState: 'merged', prHeadSha: 'abc' });
      const res = await cleanSync();
      expect(listed(res, thread.id)).toEqual([]);
      expect(listed(res, held.thread.id)).toHaveLength(1);
    });

    it('AC-8: answers no doneWorktrees field for a runner whose stored capabilities lack worktreeCleanup', async () => {
      await seedWorktree({ prState: 'merged', prHeadSha: 'abc', runnerId: runner.runnerId });
      const res = await sync();
      expect(res).not.toHaveProperty('doneWorktrees');
      // Positive control: the capable runner's sync of the same data does carry the field.
      expect((await cleanSync()).doneWorktrees).toBeInstanceOf(Array);
    });

    it('AC-9: records an idle removal of a worktree on a thread pinned to the syncing runner', async () => {
      const { thread, worktree } = await seedWorktree({ prState: 'open', writtenPaths: ['src/a.ts'] });
      const before = Date.now();
      await cleanSync({ housekeeping: { removedWorktrees: [{ threadId: thread.id, repoId: world.repoId, reason: 'idle' }] } });
      const after = await rowOf(worktree.id);
      expect(after.removedAt).toBeInstanceOf(Date);
      expect(Math.abs(after.removedAt!.getTime() - before)).toBeLessThan(60_000);
      expect(after.removedReason).toBe('idle');
      expect(after.writtenPaths).toEqual([]);
    });

    it('AC-10: ignores a removal reported for a thread pinned to another runner, and answers 200', async () => {
      const { thread, worktree } = await seedWorktree({ prState: 'open', writtenPaths: ['src/a.ts'], runnerId: otherRunnerId });
      // Positive control: the same report also names a thread pinned to this runner, and that removal is recorded.
      const own = await seedWorktree({ prState: 'open', writtenPaths: ['src/a.ts'] });
      await postSync(syncBody({ housekeeping: { removedWorktrees: [
        { threadId: thread.id, repoId: world.repoId, reason: 'idle' },
        { threadId: own.thread.id, repoId: world.repoId, reason: 'idle' },
      ] } })).expect(200);
      expect(await rowOf(worktree.id)).toMatchObject({ removedAt: null, removedReason: null, writtenPaths: ['src/a.ts'] });
      expect((await rowOf(own.worktree.id)).removedAt).toBeInstanceOf(Date);
    });

    it('AC-11: stores the reported disk usage on the runner row', async () => {
      const diskUsage = { threadsBytes: 100, workspaceBytes: 200, measuredAt: '2026-12-19T00:00:00.000Z' };
      await cleanSync({ housekeeping: { removedWorktrees: [], diskUsage } });
      expect((await prisma.runner.findUniqueOrThrow({ where: { id: cleaner.runnerId } })).diskUsage).toEqual(diskUsage);
      // A later sync with no measurement keeps the last one.
      await cleanSync({ housekeeping: { removedWorktrees: [] } });
      expect((await prisma.runner.findUniqueOrThrow({ where: { id: cleaner.runnerId } })).diskUsage).toEqual(diskUsage);
    });

    it("AC-12: refuses a removal whose reason is not pr_done or idle with 400", async () => {
      const { thread, worktree } = await seedWorktree({ prState: 'open', writtenPaths: ['src/a.ts'] });
      const body = syncBody({ housekeeping: { removedWorktrees: [{ threadId: thread.id, repoId: world.repoId, reason: 'deleted' as never }] } });
      await postSync(body).expect(400);
      expect((await rowOf(worktree.id)).removedAt).toBeNull();
      // Positive control: the same report with an accepted reason answers 200 and records the removal.
      await postSync(syncBody({ housekeeping: { removedWorktrees: [{ threadId: thread.id, repoId: world.repoId, reason: 'idle' }] } })).expect(200);
      expect((await rowOf(worktree.id)).removedAt).toBeInstanceOf(Date);
    });

    it('AC-13: refuses a report carrying 257 removals with 400', async () => {
      const { thread, worktree } = await seedWorktree({ prState: 'open' });
      const entries = (count: number) => Array.from({ length: count }, () => ({ threadId: thread.id, repoId: world.repoId, reason: 'idle' as const }));
      await postSync(syncBody({ housekeeping: { removedWorktrees: entries(257) } })).expect(400);
      expect((await rowOf(worktree.id)).removedAt).toBeNull();
      // Positive control: 256 removals, one under the cap, is accepted and recorded.
      await postSync(syncBody({ housekeeping: { removedWorktrees: entries(256) } })).expect(200);
      expect((await rowOf(worktree.id)).removedAt).toBeInstanceOf(Date);
    });

    it('AC-14: refuses a removal whose threadId is longer than 64 characters with 400', async () => {
      const body = syncBody({ housekeeping: { removedWorktrees: [{ threadId: 't'.repeat(65), repoId: world.repoId, reason: 'idle' }] } });
      await postSync(body).expect(400);
      // Positive control: a 64-character thread id, one under the cap, is accepted (it names no thread, so it is a no-op).
      await postSync(syncBody({ housekeeping: { removedWorktrees: [{ threadId: 't'.repeat(64), repoId: world.repoId, reason: 'idle' }] } })).expect(200);
    });

    it('AC-15: ignores a pr_done removal reported for a worktree whose PR is still open', async () => {
      const { thread, worktree } = await seedWorktree({ prState: 'open', prHeadSha: 'abc' });
      // Positive control: the same report also names a merged worktree, and that pr_done removal is recorded.
      const merged = await seedWorktree({ prState: 'merged', prHeadSha: 'abc' });
      await postSync(syncBody({ housekeeping: { removedWorktrees: [
        { threadId: thread.id, repoId: world.repoId, reason: 'pr_done' },
        { threadId: merged.thread.id, repoId: world.repoId, reason: 'pr_done' },
      ] } })).expect(200);
      expect((await rowOf(worktree.id)).removedAt).toBeNull();
      expect((await rowOf(merged.worktree.id)).removedAt).toBeInstanceOf(Date);
    });

    it('records a pr_done removal of a merged worktree once and stops listing it', async () => {
      const { thread, worktree } = await seedWorktree({ prState: 'merged', prHeadSha: 'abc', writtenPaths: ['src/a.ts'] });
      expect(listed(await cleanSync(), thread.id)).toHaveLength(1);

      await cleanSync({ housekeeping: { removedWorktrees: [{ threadId: thread.id, repoId: world.repoId, reason: 'pr_done' }] } });
      const after = await rowOf(worktree.id);
      expect(after).toMatchObject({ removedReason: 'pr_done', writtenPaths: [] });
      expect(after.removedAt).toBeInstanceOf(Date);
      expect(listed(await cleanSync(), thread.id)).toEqual([]);

      // A repeated report of the same removal leaves the first timestamp in place.
      await cleanSync({ housekeeping: { removedWorktrees: [{ threadId: thread.id, repoId: world.repoId, reason: 'pr_done' }] } });
      expect((await rowOf(worktree.id)).removedAt).toEqual(after.removedAt);
    });

    it('lists only PROJECT thread worktrees of ACTIVE threads', async () => {
      const repoThread = await seedWorktree({ prState: 'merged', prHeadSha: 'abc', kind: 'REPO' });
      const archived = await seedWorktree({ prState: 'merged', prHeadSha: 'abc', status: 'ARCHIVED' });
      const res = await cleanSync();
      expect(listed(res, repoThread.thread.id)).toEqual([]);
      expect(listed(res, archived.thread.id)).toEqual([]);
    });

    it('lists an eligible worktree sorted behind a full page of flow-blocked ones', async () => {
      // Finding F1: the sync lists at most one page of done worktrees, so a page-sized prefix of worktrees held back
      // by live flows must not fill that page — they can never be reported for removal, and would starve everything
      // that sorts after them on every sync.
      const blocked = Array.from({ length: 120 }, (_, i) => `zz-u3-blocked-${String(i).padStart(3, '0')}`);
      await prisma.chatThread.createMany({ data: blocked.map((id, i) => ({
        id, projectId: world.projectId, kind: 'PROJECT', repoId: null, baseRef: 'trunk', feature: `blocked-${i}`,
        title: `blocked-${i}`, createdById: world.ids.dev, backend: { kind: 'native' }, skills: [],
        specPath: `.nax/features/blocked-${i}/spec.md`, runnerId: cleaner.runnerId,
      })) });
      await prisma.threadWorktree.createMany({ data: blocked.map((threadId, i) => ({
        threadId, repoId: world.repoId, feature: `blocked-${i}`, baseRef: 'trunk',
        specPath: `.nax/features/blocked-${i}/spec.md`, prState: 'merged', prHeadSha: 'abc',
      })) });
      await prisma.fleetFlow.createMany({ data: blocked.map((threadId, i) => ({
        projectId: world.projectId, repoId: world.repoId, threadId, entry: 'THREAD', createdByType: 'USER',
        createdById: world.ids.dev, branch: `feat/blocked-${i}`, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40),
        reviewerRole: 'native:m1', supervisorRole: 'native:m1', costCapUsd: 5, state: 'RUNNING',
      })) });
      // `zzz-…` sorts after every `zz-u3-blocked-…`, so it is the row a capped page of raw candidates would cut.
      const eligible = await seedWorktree({ threadId: 'zzz-u3-eligible', prState: 'merged', prHeadSha: 'abc' });

      const res = await cleanSync();
      expect(listed(res, eligible.thread.id)).toEqual([
        { threadId: 'zzz-u3-eligible', repoId: world.repoId, feature: eligible.feature, headSha: 'abc' },
      ]);
      // The blocked worktrees stay out: each one's (threadId, repoId) still holds a live flow.
      for (const id of [blocked[0], blocked[1], blocked[blocked.length - 1]]) expect(listed(res, id)).toEqual([]);
    });

    it('rotates a full page of done worktrees, so worktrees behind it reach the runner (branch fix B4)', async () => {
      // A retained candidate is a done worktree the runner will not clean up yet — a dirty checkout, a held key, a
      // session running on it. It stays eligible on every sync, so ordering by id alone let a page of them fill the
      // whole window forever and hide a safe worktree behind them, which could never drain.
      const retained = Array.from({ length: 101 }, (_, i) => `zzz-b4-t-${String(i).padStart(3, '0')}`);
      await prisma.chatThread.createMany({ data: retained.map((id, i) => ({
        id, projectId: world.projectId, kind: 'PROJECT', repoId: null, baseRef: 'trunk', feature: `b4-${i}`,
        title: `b4-${i}`, createdById: world.ids.dev, backend: { kind: 'native' }, skills: [],
        specPath: `.nax/features/b4-${i}/spec.md`, runnerId: cleaner.runnerId,
      })) });
      await prisma.threadWorktree.createMany({ data: retained.map((threadId, i) => ({
        threadId, repoId: world.repoId, feature: `b4-${i}`, baseRef: 'trunk',
        specPath: `.nax/features/b4-${i}/spec.md`, prState: 'merged', prHeadSha: 'abc',
      })) });
      // The safe worktree sorts last of them: `zzz-b4-z` is the one the old page-order could never reach.
      const safe = await seedWorktree({ threadId: 'zzz-b4-z', prState: 'merged', prHeadSha: 'abc' });
      const wanted = [...retained, safe.thread.id];

      const seen = new Set<string>();
      for (let pass = 0; pass < 6 && wanted.some((id) => !seen.has(id)); pass += 1) {
        const res = await cleanSync();
        for (const entry of res.doneWorktrees ?? []) seen.add(entry.threadId);
      }

      expect(wanted.filter((id) => !seen.has(id))).toEqual([]);
    });
  });
});
