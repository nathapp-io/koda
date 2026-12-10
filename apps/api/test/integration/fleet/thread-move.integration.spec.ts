import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { ConflictAppException } from '../../../src/common/exceptions/conflict-app.exception';
import messages from '../../../src/i18n/en/threads.json';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, resetThrottle } from '../../helpers/http-app';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { ActorPrincipalLoader } from '../../../src/auth/principal/actor-principal.loader';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { WorkspaceThreadsService } from '../../../src/fleet/threads/workspace-threads.service';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../../../src/fleet/threads/domain/chat-thread.domain';
import { FleetJobsService } from '../../../src/fleet/jobs/fleet-jobs.service';
import { ThreadEventBus } from '../../../src/live/thread-event-bus';
import { ProjectEventBus } from '../../../src/live/project-event-bus';
import { insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import type { PrismaClient } from '../../../src/generated/prisma/client';

const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('manual thread move (HTTP + Postgres)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  /** D-2: a heartbeat or a turn that starts is its own connection and its own transaction, never the move's. */
  let recoveryDb: PrismaClient;
  let world: FleetHttpWorld;
  let config: IFleetConfig;
  let saved: Pick<IFleetConfig, 'threadsEnabled' | 'runnerOfflineSec'>;
  const auth = (who: keyof FleetHttpWorld['tokens'] = 'dev') => ({ Authorization: `Bearer ${world.tokens[who]}` });
  const path = (id: string, workspace = false) => workspace ? `/api/threads/${id}` : `/api/projects/web/threads/${id}`;
  const move = (id: string, workspace = false) => request(app.getHttpServer()).post(`${path(id, workspace)}/move`).set(auth()).send({});
  const detail = async (id: string, workspace = false) => (await request(app.getHttpServer()).get(path(id, workspace)).set(auth()).expect(200)).body.data;

  async function seed(options: { online?: boolean; enabled?: boolean; noRunner?: boolean; archived?: boolean; state?: 'QUEUED' | 'ASSIGNED' | 'RUNNING'; action?: string; workspace?: boolean; empty?: boolean } = {}) {
    const runner = await insertRunner(db, {
      createdById: world.ids.root, enabled: options.enabled ?? true,
      lastSeenAt: options.online ? new Date() : new Date(Date.now() - 600_000), protocolVersion: 4,
    });
    const thread = await db.chatThread.create({ data: {
      projectId: world.projectId, kind: options.workspace ? 'WORKSPACE' : 'REPO',
      repoId: options.workspace ? null : world.repoId, baseRef: options.workspace ? null : 'trunk',
      feature: options.workspace ? null : `move-${randomUUID()}`, title: 'Move me',
      createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
      runnerId: options.noRunner ? null : runner.id, status: options.archived ? 'ARCHIVED' : 'ACTIVE',
    } });
    let jobId: string | null = null;
    if (options.state) {
      const held = options.state !== 'QUEUED';
      const job = await db.fleetJob.create({ data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
        profiles: [], selectorLabels: [], maxCostUsd: 5, requestedById: world.ids.dev, requestedByType: 'USER',
        state: options.state, runnerId: held ? runner.id : null, pinnedRunnerId: runner.id,
        leaseEpoch: 1, firstStartedAt: options.state === 'RUNNING' ? new Date() : null, threadId: thread.id,
      } });
      jobId = job.id;
      if (options.state === 'ASSIGNED') await db.fleetCommand.create({ data: {
        runnerId: runner.id, jobId, type: 'ASSIGN', leaseEpoch: 1, payload: {},
      } });
      await db.fleetThreadTurn.create({ data: {
        jobId, threadId: thread.id, action: options.action ?? 'SESSION', instructions: '',
        backend: { kind: 'native', model: 'm1' }, skills: [], resume: true,
      } });
    }
    if (!options.empty) {
      // Deliberately leave a gap and a stale allocator: movedAfterSeq is MAX(seq), not count or nextSeq.
      await db.chatMessage.createMany({ data: [1, 7].map(seq => ({
        threadId: thread.id, seq, jobId, role: 'user', authorUserId: world.ids.dev,
        content: `message ${seq}`, status: options.state ? 'pending' : 'complete',
      })) });
    }
    return { thread, runner, jobId };
  }
  const jobState = async (id: string | null) => {
    if (id === null) throw new Error('fixture needs a turn job');
    return (await db.fleetJob.findUniqueOrThrow({ where: { id } })).state;
  };
  const stored = (id: string) => db.chatThread.findUniqueOrThrow({ where: { id } });
  const refuse = async (id: string, key: keyof typeof messages) => {
    const res = await move(id).expect(409);
    expect(res.body.message).toBe((messages[key] as Record<string, string>)['409']);
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    recoveryDb = createTestPrismaClient();
    config = app.get<IFleetConfig>(FLEET_CFG);
    saved = { threadsEnabled: config.threadsEnabled, runnerOfflineSec: config.runnerOfflineSec };
    config.threadsEnabled = true;
    config.runnerOfflineSec = 90;
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
  }, 60_000);
  beforeEach(() => resetThrottle(app));
  afterAll(async () => {
    try { await app?.close(); }
    finally {
      if (config && saved) Object.assign(config, saved);
      await recoveryDb?.$disconnect();
    }
  });

  it.each([
    { surface: 'project', injected: 'a recovery after the preflight' },
    { surface: 'workspace', injected: 'a recovery after the preflight' },
    { surface: 'project', injected: 'a refusal after the cancellation ran' },
    { surface: 'workspace', injected: 'a refusal after the cancellation ran' },
  ] as const)('F1: $surface move refused when $injected preserves queued work', async ({ surface, injected }) => {
    const { thread, runner, jobId } = await seed({ workspace: surface === 'workspace', state: 'QUEUED' });
    const repository = app.get<ChatThreadRepository>(CHAT_THREAD_REPOSITORY, { strict: false });
    const jobs = app.get(FleetJobsService);
    const eligibility = repository.moveEligibility.bind(repository);
    const cancel = jobs.cancelBeforeRunner.bind(jobs);
    const threadPublish = vi.spyOn(app.get(ThreadEventBus), 'publish');
    const projectPublish = vi.spyOn(app.get(ProjectEventBus), 'publish');
    const eligibilitySpy = vi.spyOn(repository, 'moveEligibility');
    const cancelSpy = vi.spyOn(jobs, 'cancelBeforeRunner');
    const recovery = injected === 'a recovery after the preflight';
    if (recovery) {
      eligibilitySpy.mockImplementationOnce(async (...args) => {
        const result = await eligibility(...args);
        // A real heartbeat during the read-only preflight: its own connection and its own transaction, so it commits
        // on its own and the move's authoritative check under its runner lock is the one that sees it (D-2).
        await recoveryDb.runner.update({ where: { id: runner.id }, data: { lastSeenAt: new Date(), enabled: true } });
        return result;
      });
    } else {
      cancelSpy.mockImplementationOnce(async (...args) => {
        const result = await cancel(...args);
        expect(result).toBe(true);
        // D-2: neither a recovery nor a starting turn can land here — the move holds the runner row and the thread row,
        // so both wait for its commit instead of joining its transaction. The distinct injected failure is therefore the
        // one the cancel itself can raise after its writes ran (the shape the post-cancel recheck refuses on): those
        // writes must belong to the move's transaction and roll back with it.
        throw new ConflictAppException({}, 'threads.turnRunning');
      });
    }
    try {
      // Direct entry deliberately has no approval-owned transaction to hide a service-level partial commit.
      await expect(withTestActor({ type: 'USER', id: world.ids.dev }, async () => {
        if (surface === 'project') return app.get(ThreadsService).move(world.projectId, thread.id, world.ids.dev);
        const principal = await app.get(ActorPrincipalLoader).forContext();
        return app.get(WorkspaceThreadsService).move(principal, thread.id);
      })).rejects.toMatchObject({ prefix: recovery ? 'threads.runnerStillOnline' : 'threads.turnRunning', httpStatus: 409 });
      expect(await jobState(jobId)).toBe('QUEUED');
      expect(await stored(thread.id)).toMatchObject({ runnerId: runner.id, movedAt: null, movedAfterSeq: null });
      const rows = await db.chatMessage.findMany({ where: { threadId: thread.id }, take: 10 });
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toMatchObject({ status: 'pending', errorReason: null });
      expect(await db.auditEntry.count({ where: { resourceId: thread.id } })).toBe(0);
      expect(threadPublish).not.toHaveBeenCalled();
      expect(projectPublish).not.toHaveBeenCalled();
      // The recovery case never reaches the cancel; the rollback case proves the cancellation's own writes (job state,
      // messages, its audit row) were the move transaction's, because the refusal undid all of them.
      if (recovery) expect(cancelSpy).not.toHaveBeenCalled();
      else expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      eligibilitySpy.mockRestore();
      cancelSpy.mockRestore();
      threadPublish.mockRestore();
      projectPublish.mockRestore();
    }
  });

  it('AC-1: creator moves an offline-runner thread with HTTP 200', async () => {
    const { thread } = await seed();
    await move(thread.id).expect(200);
  });
  it('AC-2: move clears runnerId', async () => {
    const { thread } = await seed();
    await move(thread.id).expect(200);
    expect((await stored(thread.id)).runnerId).toBeNull();
  });
  it('AC-3: move remembers the old runner id', async () => {
    const { thread, runner } = await seed();
    await move(thread.id).expect(200);
    expect(await stored(thread.id)).toMatchObject({ movedFromRunnerId: runner.id, movedAt: expect.any(Date) });
  });
  it('AC-4: move stores the highest message seq', async () => {
    const { thread } = await seed();
    await move(thread.id).expect(200);
    expect(await stored(thread.id)).toMatchObject({ movedAfterSeq: 7 });
    expect(await detail(thread.id)).toMatchObject({ movedAfterSeq: 7, movedAt: expect.any(String), movable: false });
  });
  it('AC-5: online enabled runner refuses with threads.runnerStillOnline without cancelling', async () => {
    const { thread, jobId } = await seed({ online: true, state: 'QUEUED' });
    await refuse(thread.id, 'runnerStillOnline');
    expect(await jobState(jobId)).toBe('QUEUED');
  });
  it('AC-6: online disabled runner can be moved', async () => {
    const { thread } = await seed({ online: true, enabled: false });
    await move(thread.id).expect(200);
  });
  it('AC-7: no pinned runner refuses with threads.moveNotNeeded', async () => {
    const { thread } = await seed({ noRunner: true });
    await refuse(thread.id, 'moveNotNeeded');
  });
  it('AC-8: archived thread refuses with threads.archived', async () => {
    const { thread } = await seed({ archived: true });
    await refuse(thread.id, 'archived');
  });
  it('AC-9: offline runner holding a RUNNING session refuses with threads.turnRunning', async () => {
    const { thread } = await seed({ state: 'RUNNING' });
    await refuse(thread.id, 'turnRunning');
  });
  it('AC-10: offline runner with a QUEUED SESSION can be moved', async () => {
    const { thread } = await seed({ state: 'QUEUED' });
    await move(thread.id).expect(200);
  });
  it('AC-11: move cancels the QUEUED SESSION job and errors its messages as cancelled', async () => {
    const { thread, jobId } = await seed({ state: 'QUEUED' });
    await move(thread.id).expect(200);
    expect(await jobState(jobId)).toBe('CANCELLED');
    const rows = await db.chatMessage.findMany({ where: { threadId: thread.id }, take: 10 });
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ status: 'errored', errorReason: 'cancelled' });
  });
  it('AC-12: active offline-runner thread with no job is movable', async () => {
    const { thread } = await seed();
    expect((await detail(thread.id)).movable).toBe(true);
  });
  it('AC-13: online enabled runner is not movable', async () => {
    const { thread } = await seed({ online: true });
    expect((await detail(thread.id)).movable).toBe(false);
  });
  it('AC-14: offline runner with a RUNNING turn is not movable', async () => {
    const { thread } = await seed({ state: 'RUNNING' });
    expect((await detail(thread.id)).movable).toBe(false);
  });
  it('workspace creator moves with the home-project key and records zero for an empty conversation', async () => {
    const { thread } = await seed({ workspace: true, empty: true });
    expect((await detail(thread.id, true)).movable).toBe(true);
    await move(thread.id, true).expect(200);
    expect(await stored(thread.id)).toMatchObject({ runnerId: null, movedAfterSeq: 0 });
  });
  it('an unstarted ASSIGNED SESSION is movable and cancelled', async () => {
    const { thread, jobId } = await seed({ state: 'ASSIGNED' });
    expect((await detail(thread.id)).movable).toBe(true);
    await move(thread.id).expect(200);
    expect(await jobState(jobId)).toBe('CANCELLED');
  });
  it('a queued PUBLISH turn is neither movable nor cancelled', async () => {
    const { thread, jobId } = await seed({ state: 'QUEUED', action: 'PUBLISH' });
    expect((await detail(thread.id)).movable).toBe(false);
    await refuse(thread.id, 'turnRunning');
    expect(await jobState(jobId)).toBe('QUEUED');
  });
});
