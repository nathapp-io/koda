import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-steer US-005 — discarding a waiting message, and queued input blocking the other actions.
 *
 * Every case enters at the public routes: `POST /projects/:slug/threads/:id/messages/:messageId/discard`
 * (and `POST /threads/:id/messages/:messageId/discard` for a workspace thread), `PATCH .../mode`,
 * `POST .../publish` and `GET .../:id` for the detail's `sendRefusal`. The world holds one
 * thread-capable runner (native `m1`, ACP `claude`, images, modes, `threadSteer: true`, protocol v4).
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-message-discard.integration.spec.ts
 */
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { ThreadEventBus, type ThreadLiveEvent } from '../../../src/live/thread-event-bus';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;

const readI18n = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(__dirname, `../../../src/i18n/en/${file}.json`), 'utf8')) as Record<string, unknown>;
const threadsMessage = (key: string): string => (readI18n('threads')[key] as Record<string, string>)['409'] as string;
/** `permissions.40003`, the sentence every refused key carries. */
const PERMISSIONS_REFUSED = readI18n('permissions')['40003'] as string;

interface MessageBody { id: string; status: string }
interface DiscardAnswer { message: MessageBody }

describeIntegration('thread message discard (PG, thread-steer US-005)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runnerId: string;
  let artifactDir: string;
  let seq = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];

  /** A thread-capable runner: native `m1`, ACP `claude`, images, modes, steering, protocol v4. */
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: ['claude'] }, threadImages: true, threadSteer: true,
  };

  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const asViewer = () => ({ Authorization: `Bearer ${world.tokens.viewer}` });

  /** A REPO thread of `web`, created by `createdById` through the real route. */
  const createThread = async (token = world.tokens.dev, createdBy?: string): Promise<string> => data<{ id: string }>(
    await request(server).post('/api/projects/web/threads').set({ Authorization: `Bearer ${token}` }).send({
      repoId: world.repoId, feature: `discard-${++seq}`, title: `Discard ${seq}`, backend: { kind: 'native', model: 'm1' },
    }).expect(201),
  ).id;

  /** A thread row written straight into PG, for a creator whose binding cannot create one (the viewer). */
  const threadRow = async (createdById: string): Promise<string> => {
    const feature = `discard-row-${++seq}`;
    const thread = await prisma.chatThread.create({ data: {
      projectId: world.projectId, kind: 'REPO', repoId: world.repoId, baseRef: 'trunk', feature, title: feature,
      createdById, backend: { kind: 'native', model: 'm1' }, skills: [], specPath: `.nax/features/${feature}/spec.md`,
    } });
    return thread.id;
  };

  /** The thread's messages of one status, seeded straight into PG (the routes are what these tests judge). */
  const seedMessage = async (threadId: string, status: string, authorUserId = world.ids.dev): Promise<string> => (await prisma.chatMessage.create({
    data: { threadId, seq: 500 + (++seq), role: 'user', authorUserId, authorType: 'USER', content: status, status },
  })).id;

  const storedStatus = async (messageId: string): Promise<string> =>
    (await prisma.chatMessage.findUniqueOrThrow({ where: { id: messageId }, select: { status: true } })).status;

  const discard = (threadId: string, messageId: string, token = world.tokens.dev) =>
    request(server).post(`/api/projects/web/threads/${threadId}/messages/${messageId}/discard`)
      .set({ Authorization: `Bearer ${token}` }).send({});

  const discardWorkspace = (threadId: string, messageId: string, token = world.tokens.dev) =>
    request(server).post(`/api/threads/${threadId}/messages/${messageId}/discard`)
      .set({ Authorization: `Bearer ${token}` }).send({});

  const detail = async (threadId: string): Promise<{ sendRefusal: string | null }> => data<{ sendRefusal: string | null }>(
    await request(server).get(`/api/projects/web/threads/${threadId}`).set(asDev()).expect(200),
  );

  /**
   * A thread whose first turn already ran and ended: the job is terminal and its message `complete`, so
   * nothing but the seeded queued input can hold the thread.
   */
  const endedTurn = async (): Promise<{ threadId: string; messageId: string }> => {
    const threadId = await createThread();
    const first = data<{ message: { id: string } }>(
      await request(server).post(`/api/projects/web/threads/${threadId}/messages`).set(asDev())
        .send({ text: 'first turn', clientMessageId: `cm-${++seq}` }).expect(201),
    );
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    await prisma.fleetJob.update({ where: { id: job.id }, data: { state: 'COMPLETED', finishedAt: new Date() } });
    await prisma.chatMessage.update({ where: { id: first.message.id }, data: { status: 'complete' } });
    return { threadId, messageId: first.message.id };
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-discard-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    ({ id: runnerId } = await insertRunner(prisma, { capabilities: THREAD_CAPS, protocolVersion: 4 }));
  }, TIMEOUT);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR'];
      else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED'];
      else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('AC-1: the author discards a waiting message (200) and it reads back discarded', async () => {
    const threadId = await createThread();
    const messageId = await seedMessage(threadId, 'waiting');

    const res = await discard(threadId, messageId).expect(200);

    expect(data<DiscardAnswer>(res).message).toMatchObject({ id: messageId, status: 'discarded' });
    expect(await storedStatus(messageId)).toBe('discarded');
    const listed = data<{ items: MessageBody[] }>(
      await request(server).get(`/api/projects/web/threads/${threadId}/messages`).set(asDev()).expect(200),
    );
    expect(listed.items.find((item) => item.id === messageId)?.status).toBe('discarded');
  }, TIMEOUT);

  it('AC-2: discarding a steering message answers 409 threads.notWaiting and leaves it steering', async () => {
    const threadId = await createThread();
    const messageId = await seedMessage(threadId, 'steering');

    const res = await discard(threadId, messageId).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: threadsMessage('notWaiting') });
    expect(await storedStatus(messageId)).toBe('steering');
  }, TIMEOUT);

  it('AC-3: discarding a complete message answers 409 threads.notWaiting', async () => {
    const threadId = await createThread();
    const messageId = await seedMessage(threadId, 'complete');

    const res = await discard(threadId, messageId).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: threadsMessage('notWaiting') });
    expect(await storedStatus(messageId)).toBe('complete');
  }, TIMEOUT);

  it('AC-4: a member who is not the author and holds only the own-row send key is refused 403', async () => {
    // `dev` holds `thread.*.own` in web (a developer binding): the any-row `thread.message.send` is not theirs.
    const threadId = await threadRow(world.ids.viewer);
    const messageId = await seedMessage(threadId, 'waiting', world.ids.viewer);

    const res = await discard(threadId, messageId).expect(403);

    expect(res.body).toMatchObject({ ret: 40003, message: PERMISSIONS_REFUSED });
    expect(await storedStatus(messageId)).toBe('waiting');
  }, TIMEOUT);

  it("AC-5: a messageId from another thread answers 404 and changes neither thread", async () => {
    const threadId = await createThread();
    const otherThreadId = await createThread();
    const foreignMessageId = await seedMessage(otherThreadId, 'waiting');

    const res = await discard(threadId, foreignMessageId).expect(404);

    expect(res.body).toMatchObject({ ret: 404, message: 'Thread not found' });
    expect(await storedStatus(foreignMessageId)).toBe('waiting');
  }, TIMEOUT);

  it("AC-6: the workspace thread's owner discards a waiting message (200) and it reads back discarded", async () => {
    const threadId = data<{ id: string }>(
      await request(server).post('/api/threads').set(asDev())
        .send({ title: `Personal ${++seq}`, homeProject: 'web', backend: { kind: 'native' } }).expect(201),
    ).id;
    const messageId = await seedMessage(threadId, 'waiting');

    const res = await discardWorkspace(threadId, messageId).expect(200);

    expect(data<DiscardAnswer>(res).message).toMatchObject({ id: messageId, status: 'discarded' });
    expect(await storedStatus(messageId)).toBe('discarded');
    // The workspace fence still answers 404 to anyone else, an owner of the installation included.
    expect(await prisma.chatThread.count({ where: { id: threadId, createdById: world.ids.dev } })).toBe(1);
  }, TIMEOUT);

  it('AC-7: a thread whose only queued message was discarded answers sendRefusal null and has no waiting message', async () => {
    const { threadId } = await endedTurn();
    const messageId = await seedMessage(threadId, 'waiting');
    expect((await detail(threadId)).sendRefusal).not.toBe('archived');

    await discard(threadId, messageId).expect(200);

    expect((await detail(threadId)).sendRefusal).toBeNull();
    expect(await prisma.chatMessage.count({ where: { threadId, status: 'waiting' } })).toBe(0);
    // With the discarded message no longer queued, the next send starts a turn instead of waiting behind it.
    const sent = data<{ jobId: string | null }>(
      await request(server).post(`/api/projects/web/threads/${threadId}/messages`).set(asDev())
        .send({ text: 'after the discard', clientMessageId: `cm-${++seq}` }).expect(201),
    );
    expect(sent.jobId).not.toBeNull();
  }, TIMEOUT);

  it('AC-8: changeMode on a thread with one waiting message and no streaming turn answers 409 threads.turnRunning', async () => {
    const { threadId } = await endedTurn();
    await seedMessage(threadId, 'waiting');

    const res = await request(server).patch(`/api/projects/web/threads/${threadId}/mode`).set(asDev()).send({ mode: 'ask' }).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: threadsMessage('turnRunning') });
    expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: threadId }, select: { mode: true } })).mode).toBe('read');
  }, TIMEOUT);

  it('AC-9: publish on a REPO thread with a live session, one waiting message and no streaming turn answers 409 threads.turnRunning', async () => {
    const threadId = await createThread();
    const first = data<{ message: { id: string }; jobId: string | null }>(
      await request(server).post(`/api/projects/web/threads/${threadId}/messages`).set(asDev())
        .send({ text: 'first turn', clientMessageId: `cm-${++seq}` }).expect(201),
    );
    if (!first.jobId) throw new Error('the first send must start a turn');
    // The turn is live on the runner and has already taken its message; only queued input is left.
    await prisma.fleetJob.update({ where: { id: first.jobId }, data: { state: 'RUNNING', runnerId, leaseEpoch: 1, startedAt: new Date(), firstStartedAt: new Date() } });
    await prisma.chatThread.update({ where: { id: threadId }, data: { runnerId, mode: 'full' } });
    await prisma.threadWorktree.updateMany({ where: { threadId }, data: { writtenPaths: ['docs/a.md'] } });
    await prisma.chatMessage.update({ where: { id: first.message.id }, data: { status: 'complete' } });
    await seedMessage(threadId, 'waiting');

    const res = await request(server).post(`/api/projects/web/threads/${threadId}/publish`).set(asDev()).send({}).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: threadsMessage('turnRunning') });
    expect(await prisma.fleetJob.count({ where: { threadId, command: 'THREAD' } })).toBe(1);
  }, TIMEOUT);

  it('AC-10: the detail of an archived thread with five waiting messages answers sendRefusal archived', async () => {
    const threadId = await createThread();
    for (let i = 0; i < 5; i += 1) await seedMessage(threadId, 'waiting');
    // The same thread, not archived, reports the queued-input refusal this story's discard releases.
    expect((await detail(threadId)).sendRefusal).toBe('inputQueueFull');

    await prisma.chatThread.update({ where: { id: threadId }, data: { status: 'ARCHIVED', archivedAt: new Date() } });

    expect((await detail(threadId)).sendRefusal).toBe('archived');
  }, TIMEOUT);

  it('AC-11: discarding through the project route publishes a message live event for it after commit', async () => {
    const threadId = await createThread();
    const messageId = await seedMessage(threadId, 'waiting');
    const bus = app.get(ThreadEventBus);
    const events: ThreadLiveEvent[] = [];
    /** Read from the application's own client when the event arrives: after the commit, the row is already discarded. */
    let statusAtPublish: string | null = null;
    let unsubscribe = (): void => undefined;
    const atPublish = new Promise<void>((resolve) => {
      // The subscription stays for the whole discard: the message event comes first, its thread event right after.
      unsubscribe = bus.subscribe(threadId, (event) => {
        events.push(event);
        if (event.type !== 'message' || event.messageId !== messageId || statusAtPublish !== null) return;
        void prisma.chatMessage.findUniqueOrThrow({ where: { id: messageId }, select: { status: true } })
          .then((row) => { statusAtPublish = row.status; resolve(); });
      });
    });

    try {
      await discard(threadId, messageId).expect(200);
      await Promise.race([atPublish, new Promise((_, reject) => setTimeout(() => reject(new Error('no live event')), 5_000))]);

      expect(events.filter((event) => event.type === 'message').map((event) => event.messageId)).toEqual([messageId]);
      expect(events.some((event) => event.type === 'thread')).toBe(true);
      expect(statusAtPublish).toBe('discarded');
    } finally {
      unsubscribe();
    }
  }, TIMEOUT);
});
