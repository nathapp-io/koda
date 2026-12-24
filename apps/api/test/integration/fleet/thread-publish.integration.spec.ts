import { canRunDbTests } from '../../helpers/test-environment';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../../src/app.module';
import { AppFactory, NathApplication } from '@nathapp/nestjs-app';
import { createFastifyAdapter } from '../../../src/common/fastify-adapter';
import { initFastifyApp } from '../../helpers/http-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { CombinedAuthGuard } from '../../../src/auth/guards/combined-auth.guard';
import { FLEET_CFG, IFleetConfig } from '../../../src/config/fleet.config';
import { resetDb } from '../../helpers/reset-db';
import { seedFleetHttpWorld, FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import { ThreadJobEffects } from '../../../src/fleet/threads/thread-job-effects';
import type { FleetJobRecord } from '../../../src/fleet/jobs/domain/fleet-job.domain';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeDb = canRunDbTests() ? describe : describe.skip;
const DATABASE_URL = process.env.DATABASE_URL;

describeDb('US-003 thread publish', () => {
  let app: NathApplication;
  let httpServer: ReturnType<INestApplication['getHttpServer']>;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let config: IFleetConfig;

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    await resetDb();
    app = await AppFactory.createFastifyApp(AppModule, createFastifyAdapter(), { abortOnError: false });
    app.setJwtAuthGuard(app.get(CombinedAuthGuard));
    app.useAppGlobalPrefix().useAppGlobalPipes().useAppGlobalFilters().useAppGlobalGuards();
    await initFastifyApp(app);
    httpServer = app.getHttpServer();
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(httpServer, db);
    config = app.get<IFleetConfig>(FLEET_CFG);
    config.threadsEnabled = true;
  }, 30_000);

  afterAll(async () => { if (app) await app.close(); });

  // thread-grow-in-place US-016: every checkout field lives on the thread's worktree row, so `over` keys that name
  // one seed that row instead of the (now column-less) thread row.
  const makeThread = (over: Record<string, unknown> = {}) => {
    const { writtenPaths, prRequestedById, prRequestedByType, specPublished, publishedSha, prUrl, prNumber, ...threadOver } = over;
    const feature = `publish-${Math.random().toString(36).slice(2)}`;
    const specPath = '.nax/features/publish/spec.md';
    return db.chatThread.create({ data: {
      projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature,
      title: 'Publish test', createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
      specPath, ...threadOver,
      worktrees: { create: {
        repoId: world.repoId, feature, baseRef: 'trunk', specPath,
        writtenPaths: (writtenPaths as string[] | undefined) ?? [],
        ...(prRequestedById === undefined ? {} : { prRequestedById: prRequestedById as string }),
        ...(prRequestedByType === undefined ? {} : { prRequestedByType: prRequestedByType as string }),
        ...(specPublished === undefined ? {} : { specPublished: specPublished as boolean }),
        ...(publishedSha === undefined ? {} : { publishedSha: publishedSha as string | null }),
        ...(prUrl === undefined ? {} : { prUrl: prUrl as string }),
        ...(prNumber === undefined ? {} : { prNumber: prNumber as number }),
      } },
    } });
  };
  const publish = (id: string, token = world.tokens.dev, body?: object) => {
    const req = request(httpServer).post(`/api/projects/web/threads/${id}/publish`).set('Authorization', `Bearer ${token}`);
    return body === undefined ? req : req.send(body);
  };
  const makeRunner = (name: string, capabilities: Record<string, unknown> = { threadWrite: true }) => db.runner.create({ data: {
    name, apiKeyHash: name, os: 'linux', arch: 'x64', labels: [], capacity: 2, capabilities: capabilities as object,
    daemonVersion: '0.1.0', protocolVersion: 4, bootId: name, enabled: true, lastSeenAt: new Date(), createdById: world.ids.root,
  } });
  const send = (id: string) => request(httpServer).post(`/api/projects/web/threads/${id}/messages`)
    .set('Authorization', `Bearer ${world.tokens.dev}`).send({ text: 'hello', clientMessageId: 'publish-busy' });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-2: refuses a message while a PLAN job for the thread is queued', async () => {
    const thread = await makeThread();
    await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'feat/plan', command: 'PLAN', feature: thread.feature,
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'QUEUED', threadId: thread.id,
    } });
    const response = await send(thread.id).expect(409);
    expect(response.body.message).toContain('Another job of this thread is still active');
    expect(await db.chatMessage.count({ where: { threadId: thread.id } })).toBe(0);
  });

  it('AC-10: refuses publish without written paths and creates no job', async () => {
    const thread = await makeThread();
    const response = await publish(thread.id).expect(409);
    expect(response.body.message).toContain('nothing to publish');
    expect(await db.fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
  });

  it('AC-3: queues one THREAD_PUBLISH command on an idle live session at its epoch', async () => {
    const runner = await makeRunner(`publish-live-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id });
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'RUNNING', leaseEpoch: 7,
      runnerId: runner.id, threadId: thread.id,
    } });
    await db.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'SESSION', initialMessageId: null, instructions: '',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    await publish(thread.id).expect(200);
    const commands = await db.fleetCommand.findMany({ where: { jobId: job.id, type: 'THREAD_PUBLISH' } });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ leaseEpoch: 7, payload: {} });
  });

  it('US-004 AC-8: live openPr publish sends a body containing the thread title', async () => {
    const runner = await makeRunner(`publish-pr-live-${Math.random().toString(36).slice(2)}`, { threadWrite: true, threadPublishPr: true });
    const thread = await makeThread({ runnerId: runner.id, mode: 'full', title: 'Ship the feature' });
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'RUNNING', leaseEpoch: 7,
      runnerId: runner.id, threadId: thread.id,
    } });
    await db.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'SESSION', initialMessageId: null, instructions: '',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    await publish(thread.id, world.tokens.dev, { openPr: true }).expect(200);
    const command = await db.fleetCommand.findFirstOrThrow({ where: { jobId: job.id, type: 'THREAD_PUBLISH' } });
    expect(command.payload).toMatchObject({ openPr: true, prBody: expect.stringContaining('Ship the feature') });
  });

  it('US-004 AC-9/10: queued PUBLISH turn snapshots openPr/body and its ASSIGN projects them', async () => {
    const runner = await makeRunner(`publish-pr-queued-${Math.random().toString(36).slice(2)}`, { threadWrite: true, threadPublishPr: true });
    const thread = await makeThread({ runnerId: runner.id, mode: 'ask', title: 'Queued PR title' });
    const response = await publish(thread.id, world.tokens.dev, { openPr: true }).expect(200);
    const jobId = (response.body.data as { jobId: string }).jobId;
    const turn = await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } });
    expect(turn).toMatchObject({ action: 'PUBLISH', openPr: true, prBody: expect.stringContaining('Queued PR title') });
    expect(await app.get(PrismaFleetJobRepository).findThreadAssign(jobId)).toMatchObject({ action: 'PUBLISH', openPr: true, prBody: turn.prBody });
  });

  it('US-004 AC-11: PUBLISH ASSIGN omits PR fields when openPr was not requested', async () => {
    const runner = await makeRunner(`publish-pr-local-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, writtenPaths: ['docs/a.md'] });
    const response = await publish(thread.id).expect(200);
    const jobId = (response.body.data as { jobId: string }).jobId;
    const assign = await app.get(PrismaFleetJobRepository).findThreadAssign(jobId);
    expect(assign).not.toHaveProperty('openPr');
    expect(assign).not.toHaveProperty('prBody');
  });

  it('US-004 AC-13: SESSION and DISCARD ASSIGNs omit PR fields despite prior thread metadata', async () => {
    const runner = await makeRunner(`publish-pr-history-${Math.random().toString(36).slice(2)}`);
    for (const action of ['SESSION', 'DISCARD'] as const) {
      const thread = await makeThread({ runnerId: runner.id, mode: 'full', prUrl: 'https://github.com/acme/app/pull/1', prNumber: 1 });
      const job = await db.fleetJob.create({ data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
        profiles: [], maxCostUsd: 0, selectorLabels: [], requestedById: world.ids.dev, state: 'QUEUED', threadId: thread.id,
      } });
      await db.fleetThreadTurn.create({ data: {
        jobId: job.id, threadId: thread.id, action, initialMessageId: null, instructions: '',
        backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
      } });
      const assign = await app.get(PrismaFleetJobRepository).findThreadAssign(job.id);
      expect(assign).not.toHaveProperty('openPr');
      expect(assign).not.toHaveProperty('prBody');
    }
  });

  it('AC-4: refuses publish while a thread message is streaming', async () => {
    const runner = await makeRunner(`publish-streaming-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id });
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'RUNNING', leaseEpoch: 3,
      runnerId: runner.id, threadId: thread.id,
    } });
    await db.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'SESSION', initialMessageId: null, instructions: '',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    await db.chatMessage.create({ data: {
      threadId: thread.id, seq: 1, role: 'assistant', content: 'streaming', status: 'streaming',
    } });
    const response = await publish(thread.id).expect(409);
    expect(response.body.message).toContain('thread turn is already running');
    expect(await db.fleetCommand.count({ where: { jobId: job.id, type: 'THREAD_PUBLISH' } })).toBe(0);
  });

  it('AC-5: refuses publish while THREAD_CLOSE is queued at the live epoch', async () => {
    const runner = await makeRunner(`publish-closing-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id });
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'RUNNING', leaseEpoch: 5,
      runnerId: runner.id, threadId: thread.id,
    } });
    await db.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'SESSION', initialMessageId: null, instructions: '',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    await db.fleetCommand.create({ data: { jobId: job.id, runnerId: runner.id, leaseEpoch: 5, type: 'THREAD_CLOSE', payload: {} } });
    const response = await publish(thread.id).expect(409);
    expect(response.body.message).toContain('closing');
    expect(await db.fleetCommand.count({ where: { jobId: job.id, type: 'THREAD_PUBLISH' } })).toBe(0);
  });

  it('AC-11: refuses publish when the thread has no pinned runner', async () => {
    const thread = await makeThread({ writtenPaths: ['docs/a.md'] });
    const response = await publish(thread.id).expect(409);
    expect(response.body.message).toContain('nothing to publish');
  });

  it('AC-6: refuses a pinned runner without threadWrite capability', async () => {
    const runner = await db.runner.create({ data: {
      name: `publish-no-write-${Math.random().toString(36).slice(2)}`, apiKeyHash: `publish-no-write-${Math.random()}`,
      os: 'linux', arch: 'x64', labels: [], capacity: 1, capabilities: {}, daemonVersion: '0.1.0', protocolVersion: 4,
      bootId: 'no-write', enabled: true, lastSeenAt: new Date(), createdById: world.ids.root,
    } });
    const thread = await makeThread({ runnerId: runner.id, writtenPaths: ['docs/a.md'] });
    const response = await publish(thread.id).expect(409);
    expect(response.body.message).toContain('outdated');
  });

  it('AC-12: refuses publish while a RUN job for the thread is active', async () => {
    const runner = await makeRunner(`publish-run-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, writtenPaths: ['docs/a.md'] });
    await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'feat/publish', command: 'RUN', feature: thread.feature,
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'RUNNING', threadId: thread.id,
    } });
    const response = await publish(thread.id).expect(409);
    expect(response.body.message).toContain('Another job of this thread is still active');
  });

  it('AC-13: refuses publish by a project member who is not the creator with 403 permissions', async () => {
    const thread = await makeThread({ writtenPaths: ['docs/a.md'] });
    const response = await publish(thread.id, world.tokens.viewer).expect(403);
    // Permissions P1 US-002: the creator compare asks for the `thread.publish` any-row key.
    expect(response.body).toEqual(expect.objectContaining({ ret: 40003, message: 'You do not have permissions to perform this action' }));
    expect(await db.fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await db.fleetCommand.count({ where: { job: { threadId: thread.id } } })).toBe(0);
  });

  it('AC-7/8: creates a zero-cost PUBLISH job and action turn for written paths', async () => {
    const runner = await makeRunner(`publish-job-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, writtenPaths: ['docs/a.md'], costUsd: 5, maxCostUsd: 1 });
    const response = await publish(thread.id).expect(200);
    const { jobId } = response.body.data as { jobId: string };
    expect(jobId).toBeTruthy();
    const job = await db.fleetJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.command).toBe('THREAD');
    expect(job.maxCostUsd.toString()).toBe('0');
    expect(await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } })).toMatchObject({
      action: 'PUBLISH', initialMessageId: null, resume: false,
    });
    const assign = await app.get(PrismaFleetJobRepository).findThreadAssign(jobId);
    expect(assign).toMatchObject({ action: 'PUBLISH', initialMessage: null, title: thread.title });
  });

  it('AC-15: PUBLISH completion leaves a closed earlier session snapshot unchanged', async () => {
    const session = {
      jobId: 'earlier-session-job', state: 'closed', resumed: true, contextReset: false,
      reason: 'session ended', at: '2026-10-01T00:00:00.000Z',
    };
    const runner = await makeRunner(`publish-session-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ session });
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], maxCostUsd: 0, selectorLabels: [], requestedById: world.ids.dev, state: 'COMPLETED',
      stateReason: 'published', threadId: thread.id, finishedAt: new Date('2026-10-02T00:00:00.000Z'), runnerId: runner.id,
    } });
    // The runner holding the job reports it ended, so the effect runs as that runner.
    const events = await withTestActor({ type: 'RUNNER', id: runner.id }, () => app.get(ThreadJobEffects).onJobEnded(job as unknown as FleetJobRecord));
    expect(events).toContainEqual(expect.objectContaining({ type: 'thread', threadId: job.threadId }));
    const saved = await db.chatThread.findUniqueOrThrow({ where: { id: thread.id }, select: { session: true } });
    expect(saved.session).toEqual(session);
  });

  it('AC-1: refuses a send while a PUBLISH thread job is active', async () => {
    const thread = await makeThread();
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], maxCostUsd: 0, selectorLabels: [], requestedById: world.ids.dev, state: 'RUNNING', threadId: thread.id,
    } });
    await db.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'PUBLISH', initialMessageId: null, instructions: '',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    const response = await send(thread.id).expect(409);
    expect(response.body.message).toContain('Another job of this thread is still active');
    expect(await db.chatMessage.count({ where: { threadId: thread.id } })).toBe(0);
  });

  // Branch fix B1: `writtenPaths` counts write_doc only, so an `ask`/`full` turn's code changes never appear in it.
  // Those modes publish the runner's own diff, so Publish must dispatch without a written path — and `read` must not.
  it('B1: creates the PUBLISH job for a full-mode thread with no written path', async () => {
    const runner = await makeRunner(`publish-full-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, mode: 'full', writtenPaths: [] });
    const response = await publish(thread.id).expect(200);
    const { jobId } = response.body.data as { jobId: string };
    expect(jobId).toBeTruthy();
    expect(await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } })).toMatchObject({ action: 'PUBLISH', mode: 'full' });
  });

  it('B1: creates the PUBLISH job for an ask-mode thread with no written path', async () => {
    const runner = await makeRunner(`publish-ask-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, mode: 'ask', writtenPaths: [] });
    const response = await publish(thread.id).expect(200);
    expect((response.body.data as { jobId: string | null }).jobId).toBeTruthy();
  });

  it('B1: keeps refusing a read-mode thread with no written path', async () => {
    const runner = await makeRunner(`publish-read-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, mode: 'read', writtenPaths: [] });
    const response = await publish(thread.id).expect(409);
    expect(response.body.message).toContain('nothing to publish');
    expect(await db.fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
  });

  it('US-003 AC-2: rejects a non-boolean openPr without creating work', async () => {
    const runner = await makeRunner(`publish-invalid-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, mode: 'full' });
    await publish(thread.id, world.tokens.dev, { openPr: 'yes' }).expect(400);
    expect(await db.fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await db.fleetCommand.count({ where: { job: { threadId: thread.id } } })).toBe(0);
  });

  it('US-003 AC-2: rejects a null openPr without creating work', async () => {
    const runner = await makeRunner(`publish-null-pr-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, mode: 'full' });
    // Omission is legal; `null` is not, and must not quietly become a local-only publish.
    await publish(thread.id, world.tokens.dev, { openPr: null }).expect(400);
    expect(await db.fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await db.fleetCommand.count({ where: { job: { threadId: thread.id } } })).toBe(0);
  });

  it('US-003 AC-3: rejects openPr on read mode without creating work', async () => {
    const runner = await makeRunner(`publish-read-pr-${Math.random().toString(36).slice(2)}`, { threadWrite: true, threadPublishPr: true });
    const thread = await makeThread({ runnerId: runner.id, mode: 'read', writtenPaths: ['docs/a.md'] });
    const response = await publish(thread.id, world.tokens.dev, { openPr: true }).expect(400);
    expect(response.body.message).toContain('Draft pull requests are not allowed');
    expect(await db.fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await db.fleetCommand.count({ where: { job: { threadId: thread.id } } })).toBe(0);
  });

  it('US-003 AC-4: rejects an outdated runner without creating work', async () => {
    const runner = await makeRunner(`publish-outdated-pr-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, mode: 'full' });
    const response = await publish(thread.id, world.tokens.dev, { openPr: true }).expect(409);
    expect(response.body.message).toContain('outdated');
    expect(await db.fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await db.fleetCommand.count({ where: { job: { threadId: thread.id } } })).toBe(0);
  });

  it('US-003 AC-5: accepted openPr records the requesting caller', async () => {
    const runner = await makeRunner(`publish-pr-${Math.random().toString(36).slice(2)}`, { threadWrite: true, threadPublishPr: true });
    const thread = await makeThread({ runnerId: runner.id, mode: 'full' });
    await publish(thread.id, world.tokens.dev, { openPr: true }).expect(200);
    expect(await db.threadWorktree.findFirstOrThrow({ where: { threadId: thread.id }, select: { prRequestedById: true, prRequestedByType: true } })).toEqual({ prRequestedById: world.ids.dev, prRequestedByType: 'USER' });
  });

  it('US-003 AC-6: publish without openPr preserves the stored requester', async () => {
    const runner = await makeRunner(`publish-pr-false-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, mode: 'full', prRequestedById: world.ids.dev, prRequestedByType: 'USER' });
    await publish(thread.id).expect(200);
    expect(await db.threadWorktree.findFirstOrThrow({ where: { threadId: thread.id }, select: { prRequestedById: true, prRequestedByType: true } })).toEqual({ prRequestedById: world.ids.dev, prRequestedByType: 'USER' });
  });

  // B1 live-session coverage: an ask/full thread with no written path publishes INTO its idle live session.
  it('B1: queues THREAD_PUBLISH on the idle live session of a full-mode thread with no written path', async () => {
    const runner = await makeRunner(`publish-full-live-${Math.random().toString(36).slice(2)}`);
    const thread = await makeThread({ runnerId: runner.id, mode: 'full', writtenPaths: [] });
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'RUNNING', leaseEpoch: 11,
      runnerId: runner.id, threadId: thread.id,
    } });
    await db.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'SESSION', initialMessageId: null, instructions: '',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false, mode: 'full',
    } });
    await publish(thread.id).expect(200);
    const commands = await db.fleetCommand.findMany({ where: { jobId: job.id, type: 'THREAD_PUBLISH' } });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ leaseEpoch: 11, payload: {} });
  });
});
