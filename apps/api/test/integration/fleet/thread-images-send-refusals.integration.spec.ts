import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-images US-006 — a send refuses malformed or ineligible images, over real HTTP and Postgres.
 *
 * Every case enters at a public message route (`POST /projects/:slug/threads/:id/messages` or
 * `POST /threads/:id/messages`), so the whole path is covered: the shape rule in the project and
 * workspace services, the eligibility, scope, expiry and total-size checks inside the send
 * transaction, the single counted attach that loses a race, and the rollback that leaves the thread
 * with no message and no command.
 *
 * Fixtures enroll an enabled, thread-capable runner advertising `threadImages` on protocol v4, so the
 * send's serve check has something to judge and no refusal here is a placement accident.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-images-send-refusals.integration.spec.ts
 */
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;

/** The `threads.json` entries these refusals answer with (English is the API's default language). */
const IMAGE_INVALID = 'One or more images cannot be attached to this message';
const IMAGES_TOO_LARGE = 'The images in this message total more than 15728640 bytes';
const INVALID_INPUT_IMAGES = 'Invalid thread input: images';

/** The API's message-wide image budget (THREAD_IMAGE_LIMITS.maxMessageBytes). */
const MAX_MESSAGE_BYTES = 15_728_640;
/** The API's per-image budget, which every fixture row below stays inside. */
const MAX_IMAGE_BYTES = 3_932_160;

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

/** How much a thread has written: the rows a refused send must not leave behind. */
interface Written {
  messages: number;
  jobs: number;
  commands: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** How long AC-14's parked transaction holds the image row: long enough for a send to reach its conditional update. */
const HOLD_MS = 500;

describeIntegration('thread image send refusals (PG, thread-images US-006)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  /** A second, unguarded client: it parks a transaction on an image row for the attach-race case. */
  let barrier: PrismaClient;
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
  const asRoot = () => ({ Authorization: `Bearer ${world.tokens.root}` });

  /** Uploads one PNG through the project route as `auth` (the caller's own image in that project). */
  const uploadPngAs = async (auth: Record<string, string>, slug = 'web'): Promise<Uploaded> => {
    const body = png(++seq);
    const created = data<{ id: string; mime: string; sizeBytes: number }>(
      await request(server).post(`/api/projects/${slug}/thread-images`)
        .set({ ...auth, 'content-type': 'image/png' }).send(body).expect(201),
    );
    return { id: created.id, mime: created.mime, sizeBytes: created.sizeBytes, sha256: sha256(body) };
  };

  /** dev's own image in project `web`. */
  const uploadPng = (): Promise<Uploaded> => uploadPngAs(asDev());

  /** An image uploaded through the workspace route: its row carries no project (US-004). */
  const uploadWorkspacePng = async (): Promise<Uploaded> => {
    const body = png(++seq);
    const created = data<{ id: string; mime: string; sizeBytes: number }>(
      await request(server).post('/api/thread-images')
        .set({ ...asDev(), 'content-type': 'image/png' }).send(body).expect(201),
    );
    return { id: created.id, mime: created.mime, sizeBytes: created.sizeBytes, sha256: sha256(body) };
  };

  const createRepoThread = async (slug = 'web', repoId = world.repoId): Promise<string> => data<{ id: string }>(
    await request(server).post(`/api/projects/${slug}/threads`).set(asDev()).send({
      repoId, feature: `refusals-${++seq}`, title: `Refusals ${seq}`, backend: { kind: 'native', model: 'm1' },
    }).expect(201),
  ).id;

  const createWorkspaceThread = async (): Promise<string> => data<{ id: string }>(
    await request(server).post('/api/threads').set(asDev())
      .send({ title: `Workspace refusals ${++seq}`, backend: { kind: 'native', model: 'm1' } }).expect(201),
  ).id;

  const sendBody = (body: Record<string, unknown>) => ({ clientMessageId: `cm-${++seq}`, ...body });

  const send = (threadId: string, body: Record<string, unknown>, slug = 'web') =>
    request(server).post(`/api/projects/${slug}/threads/${threadId}/messages`).set(asDev()).send(body);

  const sendOk = async (threadId: string, body: Record<string, unknown>): Promise<void> => {
    await send(threadId, sendBody(body)).expect(201);
  };

  /** What the thread has written so far: its messages, its jobs and every command queued on them. */
  const written = async (threadId: string): Promise<Written> => {
    const jobIds = (await prisma.fleetJob.findMany({ where: { threadId }, select: { id: true } })).map((job) => job.id);
    return {
      messages: await prisma.chatMessage.count({ where: { threadId } }),
      jobs: jobIds.length,
      commands: jobIds.length === 0 ? 0 : await prisma.fleetCommand.count({ where: { jobId: { in: jobIds } } }),
    };
  };

  /**
   * Sends `body` into `threadId`, asserts the 400 and its message key, and proves the refusal wrote
   * nothing: the thread's message, job and command counts are exactly what they were before the send.
   */
  const refusedWith = async (threadId: string, body: Record<string, unknown>, message: string, slug = 'web'): Promise<request.Response> => {
    const before = await written(threadId);
    const res = await send(threadId, sendBody(body), slug).expect(400);
    expect(res.body.message).toBe(message);
    // A ValidationAppException carries the request-parameter code; the refusal is not a generic 500.
    expect(res.body.ret).toBe(-2);
    expect(await written(threadId)).toEqual(before);
    return res;
  };

  const imageRow = (id: string) => prisma.chatImage.findUniqueOrThrow({ where: { id } });

  /**
   * A thread whose first turn is already RUNNING on the image-capable runner, with no message in flight: the
   * state in which a second send feeds the session as a `THREAD_INPUT` command instead of queueing a turn.
   */
  const liveSession = async (): Promise<string> => {
    const threadId = await createRepoThread();
    await sendOk(threadId, { text: 'first turn' });
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    await prisma.fleetJob.update({
      where: { id: job.id },
      data: { state: 'RUNNING', runnerId, leaseEpoch: 1, firstStartedAt: new Date(), startedAt: new Date() },
    });
    await prisma.chatMessage.updateMany({ where: { threadId }, data: { status: 'complete' } });
    return threadId;
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-image-refusals-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    barrier = createTestPrismaClient();
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    ({ id: runnerId } = await insertRunner(prisma, { capabilities: THREAD_CAPS, protocolVersion: 4 }));
    // AC-11 and AC-12 need the sender to act in a second project as well; every grant is a role binding.
    await grantRole(prisma, { type: 'USER', id: world.ids.dev }, 'developer', world.opsProjectId);
  }, TIMEOUT);

  afterAll(async () => {
    try {
      await barrier?.$disconnect();
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR'];
      else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED'];
      else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('AC-1: a send naming an image another user uploaded answers 400 threads.imageInvalid', async () => {
    // root is a member of `web` and may upload there; dev may send into a thread of `web`.
    const foreign = await uploadPngAs(asRoot());
    const threadId = await createRepoThread();

    await refusedWith(threadId, { text: 'not mine', imageIds: [foreign.id] }, IMAGE_INVALID);

    expect(await imageRow(foreign.id)).toMatchObject({ uploaderId: world.ids.root, attachedAt: null });
  });

  it('AC-2: a send naming an image already attached to another message answers 400 threads.imageInvalid', async () => {
    const image = await uploadPng();
    const holder = await createRepoThread();
    await sendOk(holder, { text: 'holds the picture', imageIds: [image.id] });
    const threadId = await createRepoThread();

    await refusedWith(threadId, { text: 'mine now', imageIds: [image.id] }, IMAGE_INVALID);

    // The row stays on the message that took it: the refused send attached nothing.
    const row = await imageRow(image.id);
    expect(row.threadId).toBe(holder);
    expect(row.attachedAt).not.toBeNull();
  });

  it('AC-3: a send naming an image whose expiredAt is set answers 400 threads.imageInvalid', async () => {
    const image = await uploadPng();
    await prisma.chatImage.update({ where: { id: image.id }, data: { expiredAt: new Date() } });
    const threadId = await createRepoThread();

    await refusedWith(threadId, { text: 'gone', imageIds: [image.id] }, IMAGE_INVALID);

    expect(await imageRow(image.id)).toMatchObject({ attachedAt: null, threadId: null });
  });

  it('AC-4: a project-thread send naming an image uploaded through POST /thread-images answers 400 threads.imageInvalid', async () => {
    const workspaceImage = await uploadWorkspacePng();
    const threadId = await createRepoThread();

    await refusedWith(threadId, { text: 'wrong scope', imageIds: [workspaceImage.id] }, IMAGE_INVALID);

    expect(await imageRow(workspaceImage.id)).toMatchObject({ projectId: null, attachedAt: null });
  });

  it('AC-5: a send naming an unknown image id answers 400 threads.imageInvalid', async () => {
    const threadId = await createRepoThread();

    await refusedWith(threadId, { text: 'which image?', imageIds: ['zzunknownimage'] }, IMAGE_INVALID);
  });

  it('AC-6: every refused send leaves its thread with no new message and no new command', async () => {
    // The control first: on this very path — a live session fed by a send — an accepted send does write one
    // message and one THREAD_INPUT command, so the unchanged snapshots below are the refusal's rollback.
    const control = await liveSession();
    const controlImage = await uploadPng();
    const controlBefore = await written(control);
    await send(control, sendBody({ text: 'accepted', imageIds: [controlImage.id] })).expect(201);
    expect(await written(control)).toEqual({
      ...controlBefore, messages: controlBefore.messages + 1, commands: controlBefore.commands + 1,
    });

    // another user's image
    const foreign = await uploadPngAs(asRoot());
    await refusedWith(await liveSession(), { text: 'one', imageIds: [foreign.id] }, IMAGE_INVALID);
    // an image already attached elsewhere
    const shared = await uploadPng();
    await sendOk(await createRepoThread(), { text: 'takes it', imageIds: [shared.id] });
    await refusedWith(await liveSession(), { text: 'two', imageIds: [shared.id] }, IMAGE_INVALID);
    // an expired image
    const expired = await uploadPng();
    await prisma.chatImage.update({ where: { id: expired.id }, data: { expiredAt: new Date() } });
    await refusedWith(await liveSession(), { text: 'three', imageIds: [expired.id] }, IMAGE_INVALID);
    // a workspace-scoped image in a project thread
    const workspaceImage = await uploadWorkspacePng();
    await refusedWith(await liveSession(), { text: 'four', imageIds: [workspaceImage.id] }, IMAGE_INVALID);
    // an unknown image
    await refusedWith(await liveSession(), { text: 'five', imageIds: ['zzunknownimage'] }, IMAGE_INVALID);
  });

  it('AC-7: a send whose images total 15,728,641 bytes answers 400 threads.imagesTooLarge and attaches nothing', async () => {
    // Four images at the per-image cap plus a one-byte fifth: the exact total the AC names. The upload route
    // writes 512-byte PNGs, so the fixture sets the sizes the message budget sums — every row stays within
    // the per-image cap (3,932,160), which is what makes this a message-wide refusal rather than an upload one.
    const images = [await uploadPng(), await uploadPng(), await uploadPng(), await uploadPng(), await uploadPng()];
    const sizes = [MAX_IMAGE_BYTES, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES, 1];
    await Promise.all(images.map((image, index) => prisma.chatImage.update({ where: { id: image.id }, data: { sizeBytes: sizes[index] } })));
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(MAX_MESSAGE_BYTES + 1);

    const threadId = await createRepoThread();
    await refusedWith(threadId, { text: 'too big', imageIds: images.map((image) => image.id) }, IMAGES_TOO_LARGE);

    const rows = await prisma.chatImage.findMany({ where: { id: { in: images.map((image) => image.id) } } });
    expect(rows.map((row) => [row.attachedAt, row.messageId, row.threadId])).toEqual(rows.map(() => [null, null, null]));

    // The boundary itself is allowed: the same four capped images total exactly 15,728,640 bytes.
    const boundary = await createRepoThread();
    await send(boundary, sendBody({ text: 'exactly at the budget', imageIds: images.slice(0, 4).map((image) => image.id) })).expect(201);
  });

  it('B4: a set inside the raw byte budget whose base64 runs over the encoded cap answers 400 imagesTooLarge', async () => {
    // The reviewer's set: 3,932,092 + 3 x 3,932,160 + 68 bytes total exactly the accepted 15,728,640 raw bytes, and
    // every image is inside the per-image cap. Each image is base64-encoded on its own, so the encoded total is
    // 20,971,524 characters — four past the 20,971,520 nax-agent accepts — and a runner handed that set could not send
    // it. The send is refused here, before any bytes are fetched.
    const images = [await uploadPng(), await uploadPng(), await uploadPng(), await uploadPng(), await uploadPng()];
    const sizes = [3_932_092, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES, 68];
    await Promise.all(images.map((image, index) => prisma.chatImage.update({ where: { id: image.id }, data: { sizeBytes: sizes[index] } })));
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(MAX_MESSAGE_BYTES);
    expect(sizes.reduce((sum, size) => sum + 4 * Math.ceil(size / 3), 0)).toBe(20_971_524);

    const threadId = await createRepoThread();
    await refusedWith(threadId, { text: 'encodes too big', imageIds: images.map((image) => image.id) }, IMAGES_TOO_LARGE);

    const rows = await prisma.chatImage.findMany({ where: { id: { in: images.map((image) => image.id) } } });
    expect(rows.map((row) => [row.attachedAt, row.messageId, row.threadId])).toEqual(rows.map(() => [null, null, null]));

    // The encoded boundary itself is allowed: four images at the per-image cap encode to exactly 20,971,520.
    const boundary = await createRepoThread();
    await send(boundary, sendBody({ text: 'exactly at the encoded cap', imageIds: images.slice(0, 4).map((image) => image.id) })).expect(201);
  });

  it('AC-8: a send with 11 image ids answers 400 threads.input with reason images', async () => {
    const threadId = await createRepoThread();
    const eleven = Array.from({ length: 11 }, (_, index) => `image${index}`);

    await refusedWith(threadId, { text: 'too many', imageIds: eleven }, INVALID_INPUT_IMAGES);
  });

  it('AC-9: a send with a duplicated image id answers 400 threads.input with reason images', async () => {
    const image = await uploadPng();
    const threadId = await createRepoThread();

    await refusedWith(threadId, { text: 'twice', imageIds: [image.id, image.id] }, INVALID_INPUT_IMAGES);

    expect(await imageRow(image.id)).toMatchObject({ attachedAt: null, messageId: null });
  });

  it('AC-10: two concurrent sends to different threads naming one image commit exactly one and refuse the other', async () => {
    const image = await uploadPng();
    const firstThread = await createRepoThread();
    const secondThread = await createRepoThread();

    const [first, second] = await Promise.all([
      send(firstThread, sendBody({ text: 'race one', imageIds: [image.id] })),
      send(secondThread, sendBody({ text: 'race two', imageIds: [image.id] })),
    ]);

    expect([first.status, second.status].sort()).toEqual([201, 400]);
    const refused = first.status === 400 ? first : second;
    expect(refused.body.message).toBe(IMAGE_INVALID);

    // Exactly one message exists, and the row belongs to that message's thread.
    const winner = first.status === 201 ? firstThread : secondThread;
    const row = await imageRow(image.id);
    expect(row).toMatchObject({ threadId: winner, attachedAt: row.attachedAt });
    expect(row.attachedAt).not.toBeNull();
    // Placement may add its ASSIGN command to the winning thread, so only the loser's snapshot is exact.
    expect(await written(winner)).toMatchObject({ messages: 1, jobs: 1 });
    expect(await written(first.status === 201 ? secondThread : firstThread)).toEqual({ messages: 0, jobs: 0, commands: 0 });
  });

  it('AC-11: a send into a project B thread naming an image uploaded in project A answers 400 threads.imageInvalid', async () => {
    const webImage = await uploadPng();
    const opsThread = await createRepoThread('ops', world.foreignRepoId);

    await refusedWith(opsThread, { text: 'other project', imageIds: [webImage.id] }, IMAGE_INVALID, 'ops');

    expect(await imageRow(webImage.id)).toMatchObject({ projectId: world.projectId, attachedAt: null });
  });

  it('AC-12: a workspace-thread send naming an image uploaded in a project answers 400 threads.imageInvalid', async () => {
    const projectImage = await uploadPng();
    const threadId = await createWorkspaceThread();

    const before = await written(threadId);
    const res = await request(server).post(`/api/threads/${threadId}/messages`).set(asDev())
      .send(sendBody({ text: 'workspace, project image', imageIds: [projectImage.id] })).expect(400);

    expect(res.body.message).toBe(IMAGE_INVALID);
    expect(await written(threadId)).toEqual(before);
    expect(await imageRow(projectImage.id)).toMatchObject({ projectId: world.projectId, attachedAt: null });
  });

  it('AC-13: a send whose imageIds is not an array, or names an id outside the id shape, answers 400 threads.input with reason images', async () => {
    const threadId = await createRepoThread();

    await refusedWith(threadId, { text: 'not an array', imageIds: 'not-an-array' }, INVALID_INPUT_IMAGES);
    // A JSON null is supplied, not omitted: only a missing key is the text-only send.
    await refusedWith(threadId, { text: 'null', imageIds: null }, INVALID_INPUT_IMAGES);
    await refusedWith(threadId, { text: 'bad id', imageIds: ['Not-An-Id!'] }, INVALID_INPUT_IMAGES);
    await refusedWith(threadId, { text: 'too long', imageIds: ['a'.repeat(41)] }, INVALID_INPUT_IMAGES);
  });

  it('AC-14: a send whose conditional attach matches fewer rows than ids answers 400 threads.imageInvalid with no message', async () => {
    const image = await uploadPng();
    const threadId = await createRepoThread();
    const before = await written(threadId);

    // Park a foreign transaction on the image row first, so the send reads it as unattached (its eligibility check
    // passes) and then blocks on that row for its own conditional update. The parked transaction attaches the row
    // and commits, so the send's `WHERE attachedAt IS NULL` matches nothing and the short count refuses the send.
    let locked: () => void = () => {};
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    let releasedAt = 0;
    const parked = barrier.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ChatImage" WHERE "id" = ${image.id} FOR UPDATE`;
      locked();
      await sleep(HOLD_MS);
      await tx.chatImage.update({ where: { id: image.id }, data: { attachedAt: new Date() } });
      releasedAt = Date.now();
    }, { timeout: 30_000, maxWait: 30_000 });

    await lockTaken;
    const res = await send(threadId, sendBody({ text: 'loses the race', imageIds: [image.id] }));
    const answeredAt = Date.now();
    await parked;

    // The send answered only after the row flipped and that transaction committed, which it could only do by
    // waiting on this lock: its eligibility read had already passed when the row became this message's. So the
    // refusal below comes from the counted update, not from the earlier check.
    expect(answeredAt).toBeGreaterThanOrEqual(releasedAt);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(IMAGE_INVALID);
    expect(await written(threadId)).toEqual(before);
    expect(await imageRow(image.id)).toMatchObject({ messageId: null, threadId: null });
  });

  it('AC-15: a text-only send without imageIds still answers 201 on the project and workspace message routes', async () => {
    const projectThread = await createRepoThread();
    await send(projectThread, sendBody({ text: 'hi' })).expect(201);

    const workspaceThread = await createWorkspaceThread();
    await request(server).post(`/api/threads/${workspaceThread}/messages`).set(asDev())
      .send(sendBody({ text: 'hi' })).expect(201);

    expect(await written(projectThread)).toMatchObject({ messages: 1, jobs: 1 });
    expect(await written(workspaceThread)).toMatchObject({ messages: 1, jobs: 1 });
  });

  it('R3-img: an image send into a live session on a runner disabled mid-session is not refused, like a text send', async () => {
    const threadId = await liveSession();
    const image = await uploadPng();
    await prisma.runner.update({ where: { id: runnerId }, data: { enabled: false } });
    try {
      const res = await send(threadId, sendBody({ text: 'with image', imageIds: [image.id] }));
      expect(res.status).toBe(201);
      expect((await imageRow(image.id)).attachedAt).not.toBeNull();
    } finally {
      await prisma.runner.update({ where: { id: runnerId }, data: { enabled: true } });
    }
  });
});
