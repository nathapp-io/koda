import { canRunDbTests } from '../../helpers/test-environment';
/**
 * Pre-release review R5 — removing an unattached upload (the composer's chip remove), over real HTTP and
 * Postgres. Without it the 20-image unattached quota could lock a user out until the nightly sweep.
 *
 * Every case drives the booted app (real guards, the raw-stream content-type parsers, the local-disk
 * artifact store in a per-file temp directory) so the assertions cover the wire behaviour the web app
 * and the CLI see: the 201 DTO, the stored row, the refusals and what they leave behind, the per-user
 * unattached cap, and the permission contract over the booted routes.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-images-discard.integration.spec.ts
 */
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ModulesContainer } from '@nestjs/core';
import type { NathApplication } from '@nathapp/nestjs-app';
import request from 'supertest';
import type { PrismaClient } from '../../../src/generated/prisma/client';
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




describeIntegration('thread image discard (PG, pre-release review R5)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let artifactDir: string;
  let declarations: ReturnType<typeof collectPermissionDeclarations>;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];

  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const upload = (path: string, token: string) =>
    request(server).post(path).set({ ...as(token), 'content-type': 'image/png' }).send(png(256));
  const discard = (path: string, token: string) => request(server).delete(path).set(as(token));
  const stored = (id: string): boolean => existsSync(join(artifactDir, 'thread-images', id));

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-images-discard-'));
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

  it('R5-1: the uploader removes an unattached project upload: 204, row and bytes gone', async () => {
    const { id } = data<{ id: string }>(await upload(PROJECT_PATH, world.tokens.dev).expect(201));
    expect(stored(id)).toBe(true);

    await discard(`${PROJECT_PATH}/${id}`, world.tokens.dev).expect(204);

    expect(await db.chatImage.findUnique({ where: { id } })).toBeNull();
    expect(stored(id)).toBe(false);
  });

  it('R5-2: a removed upload frees its quota slot', async () => {
    const uploaderId = world.ids.outsider;
    const ids: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      ids.push(data<{ id: string }>(await upload(WORKSPACE_PATH, world.tokens.outsider).expect(201)).id);
    }
    expect((await upload(WORKSPACE_PATH, world.tokens.outsider)).status).toBe(429);

    await discard(`${WORKSPACE_PATH}/${ids[0]}`, world.tokens.outsider).expect(204);

    await upload(WORKSPACE_PATH, world.tokens.outsider).expect(201);
    expect(await db.chatImage.count({ where: { uploaderId, attachedAt: null } })).toBe(20);
  });

  it('R5-3: another user cannot remove an upload that is not theirs (404, kept)', async () => {
    const { id } = data<{ id: string }>(await upload(PROJECT_PATH, world.tokens.dev).expect(201));

    const res = await discard(`${PROJECT_PATH}/${id}`, world.tokens.root).expect(404);

    // The same message the image read routes answer.
    expect(res.body.message).toBe('Image not found');
    expect(await db.chatImage.findUnique({ where: { id } })).not.toBeNull();
    expect(stored(id)).toBe(true);
  });

  it('R5-4: the project route cannot remove a workspace upload, nor the workspace route a project one', async () => {
    const workspace = data<{ id: string }>(await upload(WORKSPACE_PATH, world.tokens.dev).expect(201));
    const project = data<{ id: string }>(await upload(PROJECT_PATH, world.tokens.dev).expect(201));

    await discard(`${PROJECT_PATH}/${workspace.id}`, world.tokens.dev).expect(404);
    await discard(`${WORKSPACE_PATH}/${project.id}`, world.tokens.dev).expect(404);

    expect(await db.chatImage.count({ where: { id: { in: [workspace.id, project.id] } } })).toBe(2);
  });

  it('R5-5: an attached image cannot be removed (404, kept)', async () => {
    const { id } = data<{ id: string }>(await upload(PROJECT_PATH, world.tokens.dev).expect(201));
    const thread = await db.chatThread.create({
      data: {
        projectId: world.projectId, kind: 'PROJECT', title: 'attached', createdById: world.ids.dev,
        backend: { kind: 'native', model: 'm1' }, skills: [],
      },
    });
    const message = await db.chatMessage.create({
      data: { threadId: thread.id, seq: 1, role: 'user', content: 'one image', status: 'complete' },
    });
    await db.chatImage.update({ where: { id }, data: { threadId: thread.id, messageId: message.id, position: 0, attachedAt: new Date() } });

    await discard(`${PROJECT_PATH}/${id}`, world.tokens.dev).expect(404);

    expect(await db.chatImage.findUnique({ where: { id } })).not.toBeNull();
    expect(stored(id)).toBe(true);
  });

  it('R5-6: a viewer without thread.image.upload is refused', async () => {
    const { id } = data<{ id: string }>(await upload(PROJECT_PATH, world.tokens.dev).expect(201));
    expect((await discard(`${PROJECT_PATH}/${id}`, world.tokens.viewer)).status).toBe(403);
  });

  it('R5-7: the permission contract reports no violation for the two discard routes', () => {
    const routes = declarations.routes.filter((route) =>
      route.route === 'DELETE /projects/:slug/thread-images/:imageId' || route.route === 'DELETE /thread-images/:imageId');
    expect(routes.map((route) => route.route).sort()).toEqual([
      'DELETE /projects/:slug/thread-images/:imageId',
      'DELETE /thread-images/:imageId',
    ]);
    expect(findContractViolations(declarations)).toEqual([]);
  });
});
