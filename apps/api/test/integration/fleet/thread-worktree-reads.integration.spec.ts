import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { bootHttpApp, data } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('thread action worktree reads (PG, US-004)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let sequence = 0;
  const server = () => app.getHttpServer();
  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const createThread = async (runnerId: string) => {
    sequence += 1;
    const response = await request(server()).post('/api/projects/web/threads').set(auth()).send({
      kind: 'REPO', repoId: world.repoId, feature: `worktree-read-${sequence}`, title: `Worktree read ${sequence}`,
      backend: { kind: 'native', model: 'm1' },
    }).expect(201);
    const thread = data<{ id: string }>(response);
    await db.chatThread.update({ where: { id: thread.id }, data: { runnerId } });
    return thread.id;
  };
  const createRunner = async () => {
    sequence += 1;
    return db.runner.create({ data: {
      name: `thread-worktree-read-${sequence}`, apiKeyHash: `thread-worktree-read-hash-${sequence}`,
      os: 'linux', arch: 'x64', labels: [], capacity: 2,
      capabilities: { threadWrite: true, threadBackends: { native: ['m1'], acp: [] } },
      daemonVersion: '0.1.0', protocolVersion: 4, bootId: `thread-worktree-read-boot-${sequence}`,
      enabled: true, lastSeenAt: new Date(), createdById: world.ids.root,
    } });
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    app.get<IFleetConfig>(FLEET_CFG).threadsEnabled = true;
  }, 60_000);
  afterAll(async () => { await app?.close(); });

  it('AC-1: publish endpoint refuses when only the thread row has written paths', async () => {
    const runner = await createRunner();
    const threadId = await createThread(runner.id);
    await db.chatThread.update({ where: { id: threadId }, data: { writtenPaths: ['x.md'] } });
    await db.threadWorktree.updateMany({ where: { threadId }, data: { writtenPaths: [] } });

    const response = await request(server()).post(`/api/projects/web/threads/${threadId}/publish`).set(auth()).send({}).expect(409);

    expect(response.body.message).toContain('nothing to publish');
    expect(await db.fleetJob.count({ where: { threadId, command: 'THREAD' } })).toBe(0);
  });

  it('AC-2: publish endpoint creates a PUBLISH turn from worktree paths when the thread mirror is empty', async () => {
    const runner = await createRunner();
    const threadId = await createThread(runner.id);
    await db.chatThread.update({ where: { id: threadId }, data: { writtenPaths: [] } });
    await db.threadWorktree.updateMany({ where: { threadId }, data: { writtenPaths: ['x.md'] } });

    const response = await request(server()).post(`/api/projects/web/threads/${threadId}/publish`).set(auth()).send({}).expect(200);
    const { jobId } = data<{ jobId: string }>(response);

    expect(await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } })).toMatchObject({ action: 'PUBLISH' });
  });

  it('AC-3: plan endpoint refuses when only the thread row says the spec is published', async () => {
    const runner = await createRunner();
    const threadId = await createThread(runner.id);
    await db.chatThread.update({ where: { id: threadId }, data: { specPublished: true } });
    await db.threadWorktree.updateMany({ where: { threadId }, data: { specPublished: false } });

    const response = await request(server()).post(`/api/projects/web/threads/${threadId}/plan`).set(auth()).send({}).expect(409);

    expect(response.body.message).toContain("Publish the thread's spec");
    expect(await db.fleetJob.count({ where: { threadId, command: 'PLAN' } })).toBe(0);
  });

  it('AC-4: lockForFlow refuses when only the thread row says the spec is published', async () => {
    const threadId = await createThread((await createRunner()).id);
    await db.chatThread.update({ where: { id: threadId }, data: { specPublished: true } });
    await db.threadWorktree.updateMany({ where: { threadId }, data: { specPublished: false } });

    await expect(app.get(ThreadsService).lockForFlow(world.projectId, threadId)).rejects.toMatchObject({ prefix: 'threads.notPublished' });
  });

  it('AC-5: lockForFlowTransition projects publishedSha from the requested repository worktree', async () => {
    const threadId = await createThread((await createRunner()).id);
    await db.chatThread.update({ where: { id: threadId }, data: { publishedSha: 'a'.repeat(40) } });
    await db.threadWorktree.updateMany({ where: { threadId, repoId: world.repoId }, data: { publishedSha: 'b'.repeat(40) } });

    await expect(app.get(ThreadsService).lockForFlowTransition(world.projectId, threadId, world.repoId))
      .resolves.toMatchObject({ publishedSha: 'b'.repeat(40) });
  });

  it('AC-5: prContext returns requester identity from persisted worktree values', async () => {
    const threadId = await createThread((await createRunner()).id);
    await db.chatThread.update({ where: { id: threadId }, data: { prRequestedById: world.ids.dev, prRequestedByType: 'USER' } });
    await db.threadWorktree.updateMany({ where: { threadId }, data: { prRequestedById: world.ids.root, prRequestedByType: 'USER' } });

    await expect(app.get(ThreadsService).prContext(threadId)).resolves.toMatchObject({
      requestedBy: { id: world.ids.root, type: 'USER' },
    });
  });
});
