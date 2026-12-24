import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-images US-005 — a send attaches valid images, over real HTTP and Postgres.
 *
 * Every case enters at the public route (`POST /projects/:slug/threads/:id/messages` or
 * `POST /threads/:id/messages`) so the whole path is covered: the DTO, the empty-text rule, the attach
 * inside the send transaction, what the answered message carries, what the runner is told (a
 * `THREAD_INPUT` payload for a live session, the turn's `initialMessage` through `findThreadAssign`
 * when no session is live) and what every message read answers.
 *
 * Fixtures that attach images enroll an enabled, thread-capable runner advertising `threadImages` and
 * protocol v4, so the send's serve check (and US-007's later image gate) never invalidates the seam.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-images-send.integration.spec.ts
 */
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import type { ThreadImageRef } from '../../../src/fleet/common/thread-jobs';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A PNG whose IHDR declares 4 by 4; `seed` makes each upload's bytes (and digest) its own. */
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

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** What an upload answers, plus the digest the runner refs carry (the API's own). */
interface Uploaded {
  id: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
}

/** One image projection as a message read answers it. */
interface MessageImage {
  id: string;
  mime: string;
  width: number | null;
  height: number | null;
  expired: boolean;
}

interface SentMessage {
  id: string;
  seq: number;
  content: string;
  images: MessageImage[];
}

interface SendAnswer {
  message: SentMessage;
  jobId: string | null;
}

describeIntegration('thread image send (PG, thread-images US-005)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let jobs: PrismaFleetJobRepository;
  let world: FleetHttpWorld;
  let runnerId: string;
  let artifactDir: string;
  let seq = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];

  /** A thread-capable, image-capable runner on protocol v4: the send's serve check has something to judge. */
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: [] }, threadImages: true,
  };

  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  /** Uploads one PNG through the project route (the sender's own image in this project). */
  const uploadPng = async (): Promise<Uploaded> => {
    const body = png(++seq);
    const created = data<{ id: string; mime: string; sizeBytes: number }>(
      await request(server).post('/api/projects/web/thread-images')
        .set({ ...asDev(), 'content-type': 'image/png' }).send(body).expect(201),
    );
    return { id: created.id, mime: created.mime, sizeBytes: created.sizeBytes, sha256: sha256(body) };
  };

  /** Uploads one PNG through the workspace route (no project on the row). */
  const uploadWorkspacePng = async (): Promise<Uploaded> => {
    const body = png(++seq);
    const created = data<{ id: string; mime: string; sizeBytes: number }>(
      await request(server).post('/api/thread-images')
        .set({ ...asDev(), 'content-type': 'image/png' }).send(body).expect(201),
    );
    return { id: created.id, mime: created.mime, sizeBytes: created.sizeBytes, sha256: sha256(body) };
  };

  const createRepoThread = async (): Promise<string> => data<{ id: string }>(
    await request(server).post('/api/projects/web/threads').set(asDev()).send({
      repoId: world.repoId, feature: `images-${++seq}`, title: `Images ${seq}`, backend: { kind: 'native', model: 'm1' },
    }).expect(201),
  ).id;

  const createWorkspaceThread = async (): Promise<string> => data<{ id: string }>(
    await request(server).post('/api/threads').set(asDev())
      .send({ title: `Workspace images ${++seq}`, backend: { kind: 'native', model: 'm1' } }).expect(201),
  ).id;

  const sendBody = (body: Record<string, unknown>) => ({ clientMessageId: `cm-${++seq}`, ...body });

  const send = (threadId: string, body: Record<string, unknown>) =>
    request(server).post(`/api/projects/web/threads/${threadId}/messages`).set(asDev()).send(body);

  const sendOk = async (threadId: string, body: Record<string, unknown>): Promise<SendAnswer> =>
    data<SendAnswer>(await send(threadId, sendBody(body)).expect(201));

  /**
   * A thread whose first turn is already RUNNING on the image-capable runner, with no message in flight:
   * the state a second send feeds as `THREAD_INPUT` instead of queueing a new turn.
   */
  const liveSession = async (): Promise<{ threadId: string; jobId: string }> => {
    const threadId = await createRepoThread();
    await sendOk(threadId, { text: 'first turn' });
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    await prisma.fleetJob.update({
      where: { id: job.id },
      data: { state: 'RUNNING', runnerId, leaseEpoch: 1, firstStartedAt: new Date(), startedAt: new Date() },
    });
    await prisma.chatMessage.updateMany({ where: { threadId }, data: { status: 'complete' } });
    return { threadId, jobId: job.id };
  };

  /** The newest THREAD_INPUT command of a job, as its payload. */
  const lastInput = async (jobId: string): Promise<Record<string, unknown>> => {
    const command = await prisma.fleetCommand.findFirstOrThrow({
      where: { jobId, type: 'THREAD_INPUT' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return command.payload as Record<string, unknown>;
  };

  const refOf = (image: Uploaded): ThreadImageRef =>
    ({ id: image.id, mime: image.mime, sha256: image.sha256, sizeBytes: image.sizeBytes });

  const imageOf = (image: Uploaded): MessageImage =>
    ({ id: image.id, mime: image.mime, width: 4, height: 4, expired: false });

  const messages = async (threadId: string): Promise<SentMessage[]> => data<{ items: SentMessage[] }>(
    await request(server).get(`/api/projects/web/threads/${threadId}/messages`).set(asDev()).expect(200),
  ).items;

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-image-send-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    jobs = app.get(PrismaFleetJobRepository, { strict: false });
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

  it('AC-1: a send with two imageIds attaches both to the new message at position 0 and 1 with attachedAt', async () => {
    const first = await uploadPng();
    const second = await uploadPng();
    const threadId = await createRepoThread();

    const answer = await sendOk(threadId, { text: 'see this', imageIds: [first.id, second.id] });

    const rows = await prisma.chatImage.findMany({ where: { id: { in: [first.id, second.id] } }, orderBy: { position: 'asc' } });
    expect(rows.map((row) => [row.id, row.position, row.messageId, row.threadId])).toEqual([
      [first.id, 0, answer.message.id, threadId], [second.id, 1, answer.message.id, threadId],
    ]);
    expect(rows.every((row) => row.attachedAt !== null)).toBe(true);
  });

  it('AC-2: that send\'s answered message lists A then B, each expired false', async () => {
    const first = await uploadPng();
    const second = await uploadPng();
    const threadId = await createRepoThread();

    const answer = await sendOk(threadId, { text: 'see this', imageIds: [first.id, second.id] });

    expect(answer.message.images).toEqual([imageOf(first), imageOf(second)]);
  });

  it('AC-3: a send feeding a live session queues a THREAD_INPUT whose images ref A then B', async () => {
    const first = await uploadPng();
    const second = await uploadPng();
    const { threadId, jobId } = await liveSession();

    const answer = await sendOk(threadId, { text: 'and these', imageIds: [first.id, second.id] });

    expect(await lastInput(jobId)).toMatchObject({
      messageId: answer.message.id, images: [refOf(first), refOf(second)],
    });
  });

  it('AC-4: a send with imageIds and no live session creates a job whose findThreadAssign answers initialMessage.images A then B', async () => {
    const first = await uploadPng();
    const second = await uploadPng();
    const threadId = await createRepoThread();

    const answer = await sendOk(threadId, { text: 'look at these', imageIds: [first.id, second.id] });

    expect(answer.jobId).toEqual(expect.any(String));
    const assign = await jobs.findThreadAssign(answer.jobId as string);
    expect(assign?.initialMessage).toMatchObject({ messageId: answer.message.id, images: [refOf(first), refOf(second)] });
  });

  it('AC-5: a send without imageIds queues a THREAD_INPUT payload with no images key', async () => {
    const image = await uploadPng();
    // The control: a live send that names an image does carry `images`, so the absent key below is the image-less
    // send's shape rather than a payload that never carries images at all.
    const withImage = await liveSession();
    await sendOk(withImage.threadId, { text: 'with a picture', imageIds: [image.id] });
    expect((await lastInput(withImage.jobId))['images']).toEqual([refOf(image)]);

    const plain = await liveSession();
    await sendOk(plain.threadId, { text: 'no pictures here' });

    const payload = await lastInput(plain.jobId);
    expect(payload).not.toHaveProperty('images');
    expect(payload['images']).toBeUndefined();
  });

  it('AC-6: a send with empty text and one valid image id answers 201', async () => {
    const image = await uploadPng();
    const threadId = await createRepoThread();

    const answer = await sendOk(threadId, { text: '', imageIds: [image.id] });

    expect(answer.message.content).toBe('');
    expect(answer.message.images).toEqual([imageOf(image)]);
  });

  it('AC-7: a send with empty text and no imageIds answers 400 threads.input', async () => {
    const image = await uploadPng();
    const threadId = await createRepoThread();

    const res = await send(threadId, sendBody({ text: '', imageIds: [] })).expect(400);

    expect(res.body.message).toContain('Invalid thread input');
    expect(res.body.ret).not.toBe(0);
    expect(await prisma.chatMessage.count({ where: { threadId } })).toBe(0);
    // The control: the same empty text is accepted once an image is attached, so the refusal is the missing image.
    await send(threadId, sendBody({ text: '', imageIds: [image.id] })).expect(201);
  });

  it('AC-8: a resend with the same clientMessageId and other imageIds answers 200 with the first message and its images', async () => {
    const first = await uploadPng();
    const second = await uploadPng();
    const later = await uploadPng();
    const threadId = await createRepoThread();
    const clientMessageId = `cm-dup-${++seq}`;

    const created = data<SendAnswer>(await send(threadId, { text: 'once', clientMessageId, imageIds: [first.id, second.id] }).expect(201));
    const resent = await send(threadId, { text: 'once', clientMessageId, imageIds: [later.id] }).expect(200);

    const answer = data<SendAnswer>(resent);
    expect(answer.message).toMatchObject({ id: created.message.id, images: [imageOf(first), imageOf(second)] });
    const unattached = await prisma.chatImage.findUniqueOrThrow({ where: { id: later.id } });
    expect(unattached).toMatchObject({ threadId: null, messageId: null, position: null, attachedAt: null });
  });

  it('AC-9: a workspace send with an image uploaded through POST /thread-images answers 201 and attaches it', async () => {
    const threadId = await createWorkspaceThread();
    const image = await uploadWorkspacePng();

    const answer = data<SendAnswer>(await request(server).post(`/api/threads/${threadId}/messages`).set(asDev())
      .send(sendBody({ text: 'workspace picture', imageIds: [image.id] })).expect(201));

    expect(answer.message.images).toEqual([imageOf(image)]);
    const row = await prisma.chatImage.findUniqueOrThrow({ where: { id: image.id } });
    expect(row).toMatchObject({ threadId, messageId: answer.message.id, position: 0, projectId: null });
    expect(row.attachedAt).not.toBeNull();
  });

  it('AC-10: the message list answers a message without images with images: []', async () => {
    const threadId = await createRepoThread();
    const answer = await sendOk(threadId, { text: 'no pictures' });

    const items = await messages(threadId);

    expect(items.find((item) => item.id === answer.message.id)?.images).toEqual([]);
  });

  it('AC-11: the message list answers an image whose expiredAt is set with expired: true', async () => {
    const image = await uploadPng();
    const threadId = await createRepoThread();
    const answer = await sendOk(threadId, { text: 'expire me', imageIds: [image.id] });
    await prisma.chatImage.update({ where: { id: image.id }, data: { expiredAt: new Date() } });

    const items = await messages(threadId);

    expect(items.find((item) => item.id === answer.message.id)?.images).toEqual([{ ...imageOf(image), expired: true }]);
  });
});
