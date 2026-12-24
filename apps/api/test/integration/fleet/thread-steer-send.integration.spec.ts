import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-steer US-002 — a send during a turn steers it or waits, instead of answering `threads.turnRunning`.
 *
 * Every case enters at the public routes: `POST /projects/:slug/threads/:id/messages` for the send and
 * `GET /projects/:slug/threads/:id` for the detail's `sendRefusal`. The world holds a steer-capable runner
 * (native `m1`, ACP `claude`, `threadSteer: true`, protocol v4) so the steer rule's capability branch is met,
 * and a second runner without `threadSteer` for the waiting branch.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-steer-send.integration.spec.ts
 */
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readFileSync } from 'fs';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A PNG whose IHDR declares 4 by 4; `seed` makes each upload's bytes its own. */
function png(seed: number): Buffer {
  const bytes = Buffer.alloc(512 + seed, 0x20);
  Buffer.from(PNG_SIGNATURE).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  Buffer.from('IHDR').copy(bytes, 12);
  bytes.writeUInt32BE(4, 16);
  bytes.writeUInt32BE(4, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

const readI18n = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(__dirname, `../../../src/i18n/en/${file}.json`), 'utf8')) as Record<string, unknown>;
const threadsMessage = (key: string): string => (readI18n('threads')[key] as Record<string, string>)['409'] as string;

interface SentMessage { id: string; seq: number; status: string; content: string }
interface SendAnswer { message: SentMessage; jobId: string | null }

describeIntegration('thread steer send (PG, thread-steer US-002)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runnerId: string;
  let plainRunnerId: string;
  let artifactDir: string;
  let seq = 0;
  let actionSeq = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];

  /** A steer-capable, thread-capable runner: native `m1`, ACP `claude`, images, protocol v4. */
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: ['claude'] }, threadImages: true, threadSteer: true,
  };

  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  const createThread = async (backend: Record<string, unknown> = { kind: 'native', model: 'm1' }): Promise<string> => data<{ id: string }>(
    await request(server).post('/api/projects/web/threads').set(asDev()).send({
      repoId: world.repoId, feature: `steer-${++seq}`, title: `Steer ${seq}`, backend,
    }).expect(201),
  ).id;

  const sendBody = (body: Record<string, unknown>) => ({ clientMessageId: `cm-${++seq}`, ...body });

  const send = (threadId: string, body: Record<string, unknown>, token = world.tokens.dev) =>
    request(server).post(`/api/projects/web/threads/${threadId}/messages`).set({ Authorization: `Bearer ${token}` }).send(body);

  const sendOk = async (threadId: string, body: Record<string, unknown>): Promise<SendAnswer> =>
    data<SendAnswer>(await send(threadId, sendBody(body)).expect(201));

  const detail = async (threadId: string): Promise<{ sendRefusal: string | null }> => data<{ sendRefusal: string | null }>(
    await request(server).get(`/api/projects/web/threads/${threadId}`).set(asDev()).expect(200),
  );

  const storedMessage = (id: string) => prisma.chatMessage.findUniqueOrThrow({ where: { id } });

  const commandsOf = (jobId: string, type: string) => prisma.fleetCommand.findMany({ where: { jobId, type } });

  /** The thread's messages of one status, seeded straight into PG (the send path is what these tests judge). */
  const seedMessage = async (threadId: string, status: string, content = status): Promise<string> => (await prisma.chatMessage.create({
    data: { threadId, seq: 500 + (++seq), role: 'user', authorUserId: world.ids.dev, content, status },
  })).id;

  /** Answers 201 with a message, attaching one PNG uploaded through the project route. */
  const uploadPng = async (): Promise<string> => {
    const body = png(++seq);
    const created = data<{ id: string }>(
      await request(server).post('/api/projects/web/thread-images')
        .set({ ...asDev(), 'content-type': 'image/png' }).send(body).expect(201),
    );
    // The digest the API stores; only its presence matters here.
    expect(createHash('sha256').update(body).digest('hex')).toHaveLength(64);
    return created.id;
  };

  /**
   * A thread with its first turn already RUNNING on `runner` and that turn's message `streaming`: the state
   * every steer or wait case starts from. The pinned runner is the same one, as a live session pins it.
   */
  const liveTurn = async (over: { backend?: Record<string, unknown>; runner?: string } = {}): Promise<{ threadId: string; jobId: string; messageId: string }> => {
    const threadId = await createThread(over.backend);
    const first = await sendOk(threadId, { text: 'first turn' });
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    const runner = over.runner ?? runnerId;
    await prisma.fleetJob.update({
      where: { id: job.id },
      data: { state: 'RUNNING', runnerId: runner, leaseEpoch: 1, firstStartedAt: new Date(), startedAt: new Date() },
    });
    await prisma.chatThread.update({ where: { id: threadId }, data: { runnerId: runner } });
    await prisma.chatMessage.update({ where: { id: first.message.id }, data: { status: 'streaming' } });
    return { threadId, jobId: job.id, messageId: first.message.id };
  };

  /** One executed action of the thread, undelivered: what a send that starts a turn would hand over. */
  const seedUndeliveredNote = async (threadId: string): Promise<string> => {
    const request_ = await prisma.approvalRequest.create({ data: {
      permissionKey: 'ticket.comment', projectId: world.projectId, actorType: 'AGENT', actorId: world.ids.dev,
      origin: 'thread', correlationId: `corr-${++actionSeq}`, input: {}, inputHash: `hash-${++actionSeq}`,
      requiredMode: 'human', onTimeout: 'reject', approverMustHoldAction: true, requireDistinctApprover: false,
      status: 'executed', expiresAt: new Date(Date.now() + 3_600_000), result: { text: 'done' },
    } });
    await prisma.assistantActionRequest.create({ data: {
      requestId: request_.id, threadId, jobId: `job-${threadId}`, toolCallId: `tc-${++actionSeq}`,
      tool: 'koda_add_comment', preview: 'Add a comment',
    } });
    return request_.id;
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-steer-send-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    ({ id: runnerId } = await insertRunner(prisma, { capabilities: THREAD_CAPS, protocolVersion: 4 }));
    ({ id: plainRunnerId } = await insertRunner(prisma, {
      capabilities: { ...THREAD_CAPS, threadSteer: undefined }, protocolVersion: 4,
    }));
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

  it('AC-1: a text-only send to a steer-capable native turn is stored steering and queues one THREAD_STEER at the lease epoch', async () => {
    const { threadId, jobId } = await liveTurn();

    const answer = await sendOk(threadId, sendBody({ text: 'go left' }));

    expect((await storedMessage(answer.message.id)).status).toBe('steering');
    expect(answer.message.status).toBe('steering');
    const commands = await commandsOf(jobId, 'THREAD_STEER');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      runnerId, jobId, leaseEpoch: 1, payload: { messageId: answer.message.id, text: 'go left' },
    });
    // A steered message starts no turn of its own.
    expect(answer.jobId).toBeNull();
    expect(await prisma.fleetJob.count({ where: { threadId } })).toBe(1);
  });

  it('AC-2: a send to an ACP thread whose turn streams is stored waiting and queues no command', async () => {
    const { threadId, jobId } = await liveTurn({ backend: { kind: 'acp', agent: 'claude' } });

    const answer = await sendOk(threadId, sendBody({ text: 'steer the ACP turn' }));

    expect((await storedMessage(answer.message.id)).status).toBe('waiting');
    expect(await commandsOf(jobId, 'THREAD_STEER')).toHaveLength(0);
    expect(await commandsOf(jobId, 'THREAD_INPUT')).toHaveLength(0);
    expect(answer.jobId).toBeNull();
  });

  it('AC-3: a send with one image to a steer-capable native turn is stored waiting and queues no command', async () => {
    const imageId = await uploadPng();
    const { threadId, jobId } = await liveTurn();

    const answer = await sendOk(threadId, sendBody({ text: 'see this', imageIds: [imageId] }));

    expect((await storedMessage(answer.message.id)).status).toBe('waiting');
    expect(await commandsOf(jobId, 'THREAD_STEER')).toHaveLength(0);
    const image = await prisma.chatImage.findUniqueOrThrow({ where: { id: imageId } });
    expect(image).toMatchObject({ messageId: answer.message.id, threadId });
  });

  it('AC-4: a send to a native turn whose runner lacks threadSteer is stored waiting', async () => {
    const { threadId, jobId } = await liveTurn({ runner: plainRunnerId });

    const answer = await sendOk(threadId, sendBody({ text: 'no steer here' }));

    expect((await storedMessage(answer.message.id)).status).toBe('waiting');
    expect(await commandsOf(jobId, 'THREAD_STEER')).toHaveLength(0);
  });

  it('AC-5: a text-only send to a steer-capable turn that already has a waiting message is stored waiting', async () => {
    const { threadId, jobId } = await liveTurn();
    await seedMessage(threadId, 'waiting', 'queued ahead');

    const answer = await sendOk(threadId, sendBody({ text: 'behind the queue' }));

    expect((await storedMessage(answer.message.id)).status).toBe('waiting');
    expect(await commandsOf(jobId, 'THREAD_STEER')).toHaveLength(0);
  });

  it('AC-6: a send to a thread whose job is QUEUED is stored waiting', async () => {
    const threadId = await createThread();
    const first = await sendOk(threadId, { text: 'first turn' });
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    // Placement may already have assigned the turn; this AC is the queued state itself.
    await prisma.fleetJob.update({ where: { id: job.id }, data: { state: 'QUEUED', runnerId: null } });
    expect((await storedMessage(first.message.id)).status).toBe('pending');

    const answer = await sendOk(threadId, sendBody({ text: 'while queued' }));

    expect((await storedMessage(answer.message.id)).status).toBe('waiting');
    expect(await commandsOf(job.id, 'THREAD_STEER')).toHaveLength(0);
    expect(answer.jobId).toBeNull();
  });

  it('AC-7: a send to a thread with five queued messages answers 409 threads.inputQueueFull and creates no message', async () => {
    const { threadId } = await liveTurn();
    for (let i = 0; i < 5; i += 1) await seedMessage(threadId, i % 2 === 0 ? 'waiting' : 'steering', `queued ${i}`);
    const before = await prisma.chatMessage.count({ where: { threadId } });

    const res = await send(threadId, sendBody({ text: 'sixth' })).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: threadsMessage('inputQueueFull') });
    expect(await prisma.chatMessage.count({ where: { threadId } })).toBe(before);
  });

  it('AC-8: a send to an archived thread whose turn streams answers 409 threads.archived and creates no message', async () => {
    const { threadId } = await liveTurn();
    await prisma.chatThread.update({ where: { id: threadId }, data: { status: 'ARCHIVED' } });
    const before = await prisma.chatMessage.count({ where: { threadId } });

    const res = await send(threadId, sendBody({ text: 'into an archived thread' })).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: threadsMessage('archived') });
    expect(await prisma.chatMessage.count({ where: { threadId } })).toBe(before);
  });

  it('AC-9: a send to a thread at its cost cap while its turn streams answers 409 threads.costCap and creates no message', async () => {
    const { threadId } = await liveTurn();
    await prisma.chatThread.update({ where: { id: threadId }, data: { maxCostUsd: '5', costUsd: '5' } });
    const before = await prisma.chatMessage.count({ where: { threadId } });

    const res = await send(threadId, sendBody({ text: 'over the cap' })).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: threadsMessage('costCap') });
    expect(await prisma.chatMessage.count({ where: { threadId } })).toBe(before);
  });

  it('AC-10: a send by another principal than the live session\'s requester answers 409 threads.sessionOtherPrincipal', async () => {
    const { threadId } = await liveTurn();
    const before = await prisma.chatMessage.count({ where: { threadId } });

    const res = await send(threadId, sendBody({ text: 'not mine to steer' }), world.tokens.root).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: threadsMessage('sessionOtherPrincipal') });
    expect(await prisma.chatMessage.count({ where: { threadId } })).toBe(before);
  });

  it('AC-11: the detail of a thread whose turn streams answers sendRefusal null', async () => {
    const { threadId } = await liveTurn();

    expect((await detail(threadId)).sendRefusal).toBeNull();
  });

  it('AC-12: the detail of a thread whose job is QUEUED answers sendRefusal null', async () => {
    const threadId = await createThread();
    await sendOk(threadId, { text: 'first turn' });
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    await prisma.fleetJob.update({ where: { id: job.id }, data: { state: 'QUEUED', runnerId: null } });

    expect((await detail(threadId)).sendRefusal).toBeNull();
  });

  it('AC-13: the detail of a thread with five waiting messages answers sendRefusal inputQueueFull', async () => {
    const threadId = await createThread();
    await sendOk(threadId, { text: 'first turn' });
    for (let i = 0; i < 5; i += 1) await seedMessage(threadId, 'waiting', `waiting ${i}`);

    expect((await detail(threadId)).sendRefusal).toBe('inputQueueFull');
  });

  it('AC-14: a text-only send to a steer-capable RUNNING thread with one steering message and no open turn is stored waiting', async () => {
    const { threadId, jobId, messageId } = await liveTurn();
    // The turn has already taken (or finished) its open message: only a `steering` one is left.
    await prisma.chatMessage.update({ where: { id: messageId }, data: { status: 'complete' } });
    await seedMessage(threadId, 'steering', 'already steering');

    const answer = await sendOk(threadId, sendBody({ text: 'no turn to steer' }));

    expect((await storedMessage(answer.message.id)).status).toBe('waiting');
    expect(await commandsOf(jobId, 'THREAD_STEER')).toHaveLength(0);
    expect(answer.jobId).toBeNull();
  });

  it('AC-15: a send that stores a message steering leaves the thread\'s undelivered outcome notes undelivered', async () => {
    const { threadId } = await liveTurn();
    const requestId = await seedUndeliveredNote(threadId);

    const answer = await sendOk(threadId, sendBody({ text: 'steered, not a new turn' }));

    expect((await storedMessage(answer.message.id)).status).toBe('steering');
    expect(await prisma.assistantActionRequest.findUniqueOrThrow({ where: { requestId } }))
      .toMatchObject({ deliveredAt: null, deliveredMessageId: null });
  });

  /**
   * Branch fix B1: the running turn's preparation window — a slow MCP expansion, or the image reads — has no assistant
   * message yet: the turn is in flight because the person's own message is still `pending` (the runner now writes
   * `input_consumed` only when it is about to send). The send rule and Stop both judge that state, so a second send
   * must steer or wait for the turn in flight rather than open a new one the runner then refuses `turn_running`.
   */
  const preparingTurn = async (): Promise<{ threadId: string; jobId: string; messageId: string }> => {
    const threadId = await createThread();
    const first = await sendOk(threadId, { text: 'first turn' });
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    await prisma.fleetJob.update({
      where: { id: job.id },
      data: { state: 'RUNNING', runnerId, leaseEpoch: 1, firstStartedAt: new Date(), startedAt: new Date() },
    });
    await prisma.chatThread.update({ where: { id: threadId }, data: { runnerId } });
    // Left `pending`, which is what a turn still preparing its input looks like: consumed, but no turn_start yet.
    expect((await storedMessage(first.message.id)).status).toBe('pending');
    return { threadId, jobId: job.id, messageId: first.message.id };
  };

  it('branch fix B1: a send while the running turn prepares its input is stored steering and queues no THREAD_INPUT', async () => {
    const { threadId, jobId } = await preparingTurn();

    const answer = await sendOk(threadId, sendBody({ text: 'left, please' }));

    expect((await storedMessage(answer.message.id)).status).toBe('steering');
    expect(await commandsOf(jobId, 'THREAD_STEER')).toHaveLength(1);
    expect(await commandsOf(jobId, 'THREAD_INPUT')).toHaveLength(0);
    expect(answer.jobId).toBeNull();
    expect(await prisma.fleetJob.count({ where: { threadId } })).toBe(1);
  });

  it('branch fix B1: the detail of a thread whose turn prepares its input answers sendRefusal null', async () => {
    const { threadId } = await preparingTurn();

    expect((await detail(threadId)).sendRefusal).toBeNull();
  });

  it('branch fix B1: Stop is answerable while the running turn prepares its input, and queues one THREAD_STOP_TURN', async () => {
    const { threadId, jobId } = await preparingTurn();

    await request(server).post(`/api/projects/web/threads/${threadId}/stop`).set(asDev()).send({}).expect(200);

    expect(await commandsOf(jobId, 'THREAD_STOP_TURN')).toHaveLength(1);
  });
});
