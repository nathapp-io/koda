import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-images US-004 — the two image upload routes over real HTTP and Postgres.
 *
 * Every case drives the booted app (real guards, the raw-stream content-type parsers, the local-disk
 * artifact store in a per-file temp directory) so the assertions cover the wire behaviour the web app
 * and the CLI see: the 201 DTO, the stored row, the refusals and what they leave behind, the per-user
 * unattached cap, and the permission contract over the booted routes.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-images-upload.integration.spec.ts
 */
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ModulesContainer } from '@nestjs/core';
import type { NathApplication } from '@nathapp/nestjs-app';
import request from 'supertest';
import type { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { AssistantToolRegistry } from '../../../src/fleet/assistant/assistant-tool.registry';
import { collectPermissionDeclarations, findContractViolations } from '../../../src/permissions/test-helpers/permission-contract';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, data } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PROJECT_PATH = '/api/projects/web/thread-images';
const WORKSPACE_PATH = '/api/thread-images';

/** A PNG of `size` bytes whose IHDR declares 4 by 4 — the upload reads only the header. */
function png(size = 1024): Buffer {
  const bytes = Buffer.alloc(size);
  Buffer.from(PNG_SIGNATURE).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  Buffer.from('IHDR').copy(bytes, 12);
  bytes.writeUInt32BE(4, 16);
  bytes.writeUInt32BE(4, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

/** JPEG bytes (the sniffer reads only the marker); JPEG keeps null dimensions. */
function jpeg(size = 128): Buffer {
  const bytes = Buffer.alloc(size, 0x20);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  return bytes;
}

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect/></svg>', 'utf8');
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** The English `threads.*` messages the refusals answer with, read from `src/i18n/en/threads.json`. */
const MESSAGE = {
  tooLarge: 'An image must be at most 3932160 bytes',
  quota: 'Too many unsent images; send or remove some before uploading more',
  type: 'Only PNG, JPEG, GIF and WebP images are accepted',
} as const;

describeIntegration('thread image upload (PG, thread-images US-004)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let artifactDir: string;
  let declarations: ReturnType<typeof collectPermissionDeclarations>;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  let seedCounter = 0;

  const as = (token: string) => ({ Authorization: `Bearer ${token}` });

  const upload = (path: string, token: string, body: Buffer, contentType = 'image/png') =>
    request(server).post(path).set({ ...as(token), 'content-type': contentType }).send(body);

  /** Every object the store holds under `thread-images/`, so a refused upload can be shown to add none. */
  const storedObjects = (): string[] => {
    const dir = join(artifactDir, 'thread-images');
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true }).map(String).sort();
  };

  /** The columns an upload writes, for the rows a case seeds itself. */
  const seedRow = (uploaderId: string, over: Partial<Prisma.ChatImageCreateManyInput> = {}): Prisma.ChatImageCreateManyInput => {
    seedCounter += 1;
    const id = `seed${seedCounter}${Date.now().toString(36)}`;
    return {
      id, uploaderId, projectId: null, mime: 'image/png', sizeBytes: 8, sha256: 'b'.repeat(64),
      width: null, height: null, storageKey: `thread-images/${id}`, ...over,
    };
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-images-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server, db);
    declarations = collectPermissionDeclarations(app.get(ModulesContainer), app.get(AssistantToolRegistry));
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
    if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR'];
    else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
    rmSync(artifactDir, { recursive: true, force: true });
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: a project member holding thread.image.upload uploads a 1 KB PNG and gets the DTO', async () => {
    const body = png(1024);

    const created = data<Record<string, unknown>>(await upload(PROJECT_PATH, world.tokens.dev, body).expect(201));

    expect(created).toEqual({ id: expect.stringMatching(/^[a-z0-9]{1,40}$/), mime: 'image/png', sizeBytes: 1024, width: 4, height: 4 });
    expect(created['sizeBytes']).toBe(body.byteLength);
  });

  it('AC-2: the upload writes an unattached ChatImage row for the caller and the project, with the body digest', async () => {
    const body = png(512);

    const created = data<{ id: string }>(await upload(PROJECT_PATH, world.tokens.dev, body).expect(201));
    const row = await db.chatImage.findUniqueOrThrow({ where: { id: created.id } });

    expect(row).toMatchObject({
      uploaderId: world.ids.dev,
      projectId: world.projectId,
      attachedAt: null,
      sha256: sha256(body),
      sizeBytes: 512,
      mime: 'image/png',
      storageKey: `thread-images/${created.id}`,
    });
    expect(row.threadId).toBeNull();
    expect(row.messageId).toBeNull();
    expect(storedObjects()).toContain(created.id);
  });

  it('AC-3: a workspace upload by a user holding thread.workspace.image.upload stores a row with projectId null', async () => {
    const created = data<{ id: string }>(await upload(WORKSPACE_PATH, world.tokens.dev, png(256)).expect(201));

    const row = await db.chatImage.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.projectId).toBeNull();
    expect(row.uploaderId).toBe(world.ids.dev);
  });

  it('AC-4: the project route refuses a viewer and accepts a developer', async () => {
    const refused = await upload(PROJECT_PATH, world.tokens.viewer, png(128));

    expect(refused.status).toBe(403);
    expect(await db.chatImage.count({ where: { uploaderId: world.ids.viewer } })).toBe(0);

    await upload(PROJECT_PATH, world.tokens.dev, png(128)).expect(201);
  });

  it('AC-5: an upload of 3,932,161 bytes answers 413 threads.imageTooLarge', async () => {
    const res = await upload(PROJECT_PATH, world.tokens.dev, Buffer.alloc(3_932_161, 0x89));

    expect(res.status).toBe(413);
    expect(res.body.message).toBe(MESSAGE.tooLarge);
  });

  it('AC-6: SVG bytes sent as image/png answer 415 threads.imageType', async () => {
    const res = await upload(PROJECT_PATH, world.tokens.dev, SVG, 'image/png');

    expect(res.status).toBe(415);
    expect(res.body.message).toBe(MESSAGE.type);
  });

  it('AC-7: an empty body sent as image/png answers 415 threads.imageType', async () => {
    const res = await upload(PROJECT_PATH, world.tokens.dev, Buffer.alloc(0), 'image/png');

    expect(res.status).toBe(415);
    expect(res.body.message).toBe(MESSAGE.type);
  });

  it('AC-8: the oversized, SVG and empty uploads leave no ChatImage row and no stored object', async () => {
    const objectsBefore = storedObjects();
    const rowsBefore = await db.chatImage.count({ where: { uploaderId: world.ids.dev } });

    await upload(PROJECT_PATH, world.tokens.dev, Buffer.alloc(3_932_161, 0x89)).expect(413);
    await upload(PROJECT_PATH, world.tokens.dev, SVG, 'image/png').expect(415);
    await upload(PROJECT_PATH, world.tokens.dev, Buffer.alloc(0), 'image/png').expect(415);

    expect(await db.chatImage.count({ where: { uploaderId: world.ids.dev } })).toBe(rowsBefore);
    expect(storedObjects()).toEqual(objectsBefore);
  });

  it('AC-9: a caller already holding 20 unattached images answers 429 threads.imageQuota and reads nothing', async () => {
    const uploaderId = world.ids.outsider;
    await db.chatImage.createMany({ data: Array.from({ length: 20 }, () => seedRow(uploaderId)) });

    const res = await upload(WORKSPACE_PATH, world.tokens.outsider, png(64));

    expect(res.status).toBe(429);
    expect(res.body.message).toBe(MESSAGE.quota);
    expect(await db.chatImage.count({ where: { uploaderId } })).toBe(20);
  });

  it('AC-10: a caller whose 20 images are all attached may still upload', async () => {
    const uploaderId = world.ids.root;
    const thread = await db.chatThread.create({
      data: {
        projectId: world.projectId, kind: 'PROJECT', title: 'attached images', createdById: uploaderId,
        backend: { kind: 'native', model: 'm1' }, skills: [],
      },
    });
    const message = await db.chatMessage.create({
      data: { threadId: thread.id, seq: 1, role: 'user', content: 'twenty images', status: 'complete' },
    });
    await db.chatImage.createMany({
      data: Array.from({ length: 20 }, (_, index) => seedRow(uploaderId, {
        threadId: thread.id, messageId: message.id, position: index, attachedAt: new Date(),
      })),
    });

    const created = data<{ id: string }>(await upload(WORKSPACE_PATH, world.tokens.root, png(200)).expect(201));

    expect((await db.chatImage.findUniqueOrThrow({ where: { id: created.id } })).attachedAt).toBeNull();
  });

  it('AC-11: JPEG bytes sent as image/png are stored as image/jpeg', async () => {
    const body = jpeg(128);

    const created = data<{ id: string; mime: string; width: number | null; height: number | null }>(
      await upload(PROJECT_PATH, world.tokens.dev, body, 'image/png').expect(201),
    );

    expect(created.mime).toBe('image/jpeg');
    expect(created.width).toBeNull();
    expect(created.height).toBeNull();
    expect((await db.chatImage.findUniqueOrThrow({ where: { id: created.id } })).mime).toBe('image/jpeg');
  });

  it('AC-13: the permission contract reports no ungated-approvable-write violation for the two upload routes', () => {
    const routes = declarations.routes.filter((route) => route.route === 'POST /projects/:slug/thread-images' || route.route === 'POST /thread-images');

    expect(routes.map((route) => [route.route, route.method, route.requires?.keys, route.gated])).toEqual([
      ['POST /projects/:slug/thread-images', 'POST', ['thread.image.upload'], false],
      ['POST /thread-images', 'POST', ['thread.workspace.image.upload'], false],
    ]);
    expect(findContractViolations(declarations).filter((violation) => violation.kind === 'ungated-approvable-write')).toEqual([]);
    expect(findContractViolations(declarations)).toEqual([]);
  });
});
