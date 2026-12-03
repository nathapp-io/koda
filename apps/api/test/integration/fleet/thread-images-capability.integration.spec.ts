import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-images US-007 — the runner image capability gate, over real HTTP and Postgres.
 *
 * A send carrying images needs a runner that advertises `threadImages`: it is refused up front when none can take
 * images (a live session included, AC-8/AC-9), and a text-only send on the same fleet keeps working (AC-10). Both
 * placement entry points are covered: `PlacementService.placeJob` for a queued turn (AC-11) and the runner sync's
 * `fillRunnerThreads` (AC-12).
 *
 * Fixtures enroll a thread-capable runner on protocol v4 for every case, because `threadServeMisfit` answers null
 * when no thread-capable runner is enrolled at all — the fleet is not set up yet, so there is nothing to judge.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-images-capability.integration.spec.ts
 */
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { PlacementService } from '../../../src/fleet/jobs/placement.service';
import type { RunnerCapabilities, SyncRequest, SyncResponse } from '../../../src/fleet/common/protocol';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, insertRunner, seedFleetHttpWorld, syncBody, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;

/** The `threads.json` refusal these sends answer with (English is the API's default language). */
const IMAGES_UNSUPPORTED = 'No enabled runner can receive images for this thread, so the message cannot be sent';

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

/** What an upload answers. */
interface Uploaded {
  id: string;
  sha256: string;
}

interface SentMessage {
  id: string;
  images: Array<{ id: string }>;
}

interface SendAnswer {
  message: SentMessage;
  jobId: string | null;
}

/** How much a thread has written: the rows a refused send must not leave behind. */
interface Written {
  messages: number;
  jobs: number;
  commands: number;
}

/** A runner whose lastSeenAt predates any placement window: offline for every test that does not enroll one. */
const OFFLINE_AT = new Date('2020-01-01T00:00:00.000Z');

const secondsAgo = (seconds: number): Date => new Date(Date.now() - seconds * 1_000);

describeIntegration('thread image capability gate (PG, thread-images US-007)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let placement: PlacementService;
  let world: FleetHttpWorld;
  let artifactDir: string;
  let seq = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];
  const savedSyncWait = process.env['FLEET_SYNC_WAIT_MS'];

  /** A thread-capable runner on protocol v4; `threadImages` is the capability every case here turns on or off. */
  const threadCaps = (over: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: [] }, ...over,
  });

  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  /** Uploads one PNG as dev, so the only thing standing between the send and a 201 is the runner capability. */
  const uploadPng = async (): Promise<Uploaded> => {
    const body = png(++seq);
    const created = data<{ id: string }>(
      await request(server).post('/api/projects/web/thread-images')
        .set({ ...asDev(), 'content-type': 'image/png' }).send(body).expect(201),
    );
    return { id: created.id, sha256: sha256(body) };
  };

  const createRepoThread = async (): Promise<string> => data<{ id: string }>(
    await request(server).post('/api/projects/web/threads').set(asDev()).send({
      repoId: world.repoId, feature: `capability-${++seq}`, title: `Capability ${seq}`, backend: { kind: 'native', model: 'm1' },
    }).expect(201),
  ).id;

  const sendBody = (body: Record<string, unknown>) => ({ clientMessageId: `cm-${++seq}`, ...body });

  const send = (threadId: string, body: Record<string, unknown>) =>
    request(server).post(`/api/projects/web/threads/${threadId}/messages`).set(asDev()).send(body);

  const sendOk = async (threadId: string, body: Record<string, unknown>): Promise<SendAnswer> =>
    data<SendAnswer>(await send(threadId, sendBody(body)).expect(201));

  /** What the thread has written so far: its messages, its jobs and every command queued on them. */
  const written = async (threadId: string): Promise<Written> => {
    const jobIds = (await prisma.fleetJob.findMany({ where: { threadId }, select: { id: true } })).map((job) => job.id);
    return {
      messages: await prisma.chatMessage.count({ where: { threadId } }),
      jobs: jobIds.length,
      commands: jobIds.length === 0 ? 0 : await prisma.fleetCommand.count({ where: { jobId: { in: jobIds } } }),
    };
  };

  /** An enabled, online, thread-capable runner; `images` decides whether it advertises `threadImages`. */
  const insertThreadRunner = async (over: { images: boolean; lastSeenAt?: Date }): Promise<{ id: string }> =>
    insertRunner(prisma, {
      capabilities: threadCaps(over.images ? { threadImages: true } : {}),
      protocolVersion: 4, threadCapacity: 2, lastSeenAt: over.lastSeenAt ?? new Date(),
    });

  /**
   * A thread whose first turn is already RUNNING on `runnerId`, with no message in flight: the state in which a
   * second send feeds the session as a `THREAD_INPUT` command instead of queueing a new turn.
   */
  const liveSession = async (runnerId: string): Promise<{ threadId: string; jobId: string }> => {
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

  const sync = async (apiKey: string, over: Partial<SyncRequest> = {}) =>
    data<SyncResponse>(await request(server).post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${apiKey}` })
      .send(syncBody({ protocolVersion: 4, bootId: 'boot-1', freeSlots: 0, ...over })).expect(200));

  const jobOf = (id: string) => prisma.fleetJob.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-image-capability-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    process.env['FLEET_SYNC_WAIT_MS'] = '0';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    placement = app.get(PlacementService, { strict: false });
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
  }, TIMEOUT);

  beforeEach(async () => {
    // Every runner an earlier test enrolled is disabled and offline, so only the runner a test inserts is a candidate.
    await prisma.runner.updateMany({ data: { enabled: false, lastSeenAt: OFFLINE_AT } });
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      for (const [key, value] of [['FLEET_ARTIFACT_DIR', savedArtifactDir], ['FLEET_THREADS_ENABLED', savedThreadsEnabled], ['FLEET_SYNC_WAIT_MS', savedSyncWait]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('AC-8: a send with images to a session RUNNING on a runner without threadImages answers 409 threads.imagesUnsupported', async () => {
    const runner = await insertThreadRunner({ images: false });
    const image = await uploadPng();
    const { threadId } = await liveSession(runner.id);
    const before = await written(threadId);

    const res = await send(threadId, sendBody({ text: 'see this', imageIds: [image.id] })).expect(409);

    expect(res.body.message).toBe(IMAGES_UNSUPPORTED);
    expect(res.body.ret).not.toBe(0);
    // Nothing written: the refusal runs before the message, its image attach and the THREAD_INPUT command.
    expect(await written(threadId)).toEqual(before);
    expect(await prisma.chatImage.findUniqueOrThrow({ where: { id: image.id } })).toMatchObject({ attachedAt: null, messageId: null, threadId: null });
  });

  it('AC-8 control: the same live send with images answers 201 once the hosting runner advertises threadImages', async () => {
    // Without this control the 409 above would also pass on a rule that refused every image send.
    const runner = await insertThreadRunner({ images: true });
    const image = await uploadPng();
    const { threadId, jobId } = await liveSession(runner.id);
    const before = await written(threadId);

    const answer = await sendOk(threadId, { text: 'see this', imageIds: [image.id] });

    expect(answer.message.images.map((entry) => entry.id)).toEqual([image.id]);
    expect(await written(threadId)).toEqual({ ...before, messages: before.messages + 1, commands: before.commands + 1 });
    const input = await prisma.fleetCommand.findFirstOrThrow({ where: { jobId, type: 'THREAD_INPUT' } });
    // The capability decides, not the runner: the image ref reaches the runner that can read it.
    expect((input.payload as { images?: Array<{ id: string; sha256: string }> }).images?.[0]).toMatchObject({ id: image.id, sha256: image.sha256 });
  });

  it('AC-9: a send with images and no live session, when the only enabled thread-capable runner lacks threadImages, answers 409 and writes nothing', async () => {
    await insertThreadRunner({ images: false });
    const image = await uploadPng();
    const threadId = await createRepoThread();
    const before = await written(threadId);

    const res = await send(threadId, sendBody({ text: 'look at this', imageIds: [image.id] })).expect(409);

    expect(res.body.message).toBe(IMAGES_UNSUPPORTED);
    expect(await written(threadId)).toEqual({ ...before, messages: 0, jobs: 0, commands: 0 });
    expect(await prisma.chatImage.findUniqueOrThrow({ where: { id: image.id } })).toMatchObject({ attachedAt: null, messageId: null });
  });

  it('AC-10: a send without images to a session RUNNING on a runner without threadImages answers 201 as today', async () => {
    const runner = await insertThreadRunner({ images: false });
    const { threadId, jobId } = await liveSession(runner.id);
    const before = await written(threadId);

    const answer = await sendOk(threadId, { text: 'text only' });

    expect(answer.message.images).toEqual([]);
    expect(await written(threadId)).toEqual({ ...before, messages: before.messages + 1, commands: before.commands + 1 });
    const input = await prisma.fleetCommand.findFirstOrThrow({ where: { jobId, type: 'THREAD_INPUT' } });
    expect(input.payload).not.toHaveProperty('images');
  });

  it('AC-11: placeJob skips a runner without threadImages and assigns an image turn to a runner with it', async () => {
    const image = await uploadPng();
    // No runner is a candidate yet, so both turns queue without being placed.
    const imageThreadId = await createRepoThread();
    const imageAnswer = await sendOk(imageThreadId, { text: 'look', imageIds: [image.id] });
    const controlThreadId = await createRepoThread();
    const controlAnswer = await sendOk(controlThreadId, { text: 'text only' });
    const imageJobId = imageAnswer.jobId as string;
    const controlJobId = controlAnswer.jobId as string;
    expect(await jobOf(imageJobId)).toMatchObject({ state: 'QUEUED', runnerId: null });

    // The image-less runner sorts first among equals (older lastSeenAt, same load), so only the image rule skips it.
    const plain = await insertThreadRunner({ images: false, lastSeenAt: secondsAgo(30) });
    const capable = await insertThreadRunner({ images: true });
    // dispatch reaches placeJob for the requester's job, so a direct call runs as that requester (dev).
    const place = (jobId: string) => withTestActor({ type: 'USER', id: world.ids.dev }, () => placement.placeJob(jobId));
    const control = await place(controlJobId);
    expect(control).toMatchObject({ assigned: true, runnerId: plain.id });

    const placed = await place(imageJobId);

    expect(placed).toMatchObject({ assigned: true, runnerId: capable.id });
    // The image-less runner is the one the image rule refused; it sorted first and had a free slot.
    expect(placed.misfits.find((misfit) => misfit.runnerId === plain.id)).toEqual({
      runnerId: plain.id, name: expect.any(String), reason: 'thread_images',
    });
    expect(placed.misfits.some((misfit) => misfit.runnerId === capable.id)).toBe(false);
    expect(await jobOf(imageJobId)).toMatchObject({ state: 'ASSIGNED', runnerId: capable.id });
    // The ASSIGN command went to the image-capable runner only.
    expect(await prisma.fleetCommand.count({ where: { jobId: imageJobId, type: 'ASSIGN', runnerId: capable.id } })).toBe(1);
    expect(await prisma.fleetCommand.count({ where: { jobId: imageJobId, type: 'ASSIGN', runnerId: plain.id } })).toBe(0);
  });

  it('AC-12: a sync from a runner without threadImages does not assign an image turn to it', async () => {
    const image = await uploadPng();
    const threadId = await createRepoThread();
    const answer = await sendOk(threadId, { text: 'look', imageIds: [image.id] });
    const jobId = answer.jobId as string;
    expect(await jobOf(jobId)).toMatchObject({ state: 'QUEUED', runnerId: null });

    const plain = await enrollRunner(server, world.tokens.root, `no-images-${++seq}`, { capabilities: threadCaps() });
    const declined = await sync(plain.apiKey, { capabilities: threadCaps() });

    expect(declined.commands.filter((command) => command.type === 'ASSIGN' && command.jobId === jobId)).toEqual([]);
    expect(await jobOf(jobId)).toMatchObject({ state: 'QUEUED', runnerId: null });

    // The control: the same queued turn is assigned as soon as a runner advertising threadImages syncs.
    const capable = await enrollRunner(server, world.tokens.root, `with-images-${++seq}`, { capabilities: threadCaps({ threadImages: true }) });
    const accepted = await sync(capable.apiKey, { capabilities: threadCaps({ threadImages: true }) });

    expect(accepted.commands.some((command) => command.type === 'ASSIGN' && command.jobId === jobId)).toBe(true);
    expect(await jobOf(jobId)).toMatchObject({ state: 'ASSIGNED', runnerId: capable.runnerId });
  });
});
