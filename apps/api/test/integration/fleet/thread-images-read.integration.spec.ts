import { canRunDbTests } from '../../helpers/test-environment';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, loginToken, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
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

describeIntegration('thread image read routes (PG, thread-images US-008)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let unprivilegedToken: string;
  let artifactDir: string;
  let seq = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: [] }, threadImages: true,
  };
  const auth = (who: 'root' | 'dev' | 'viewer' | 'outsider' | 'unprivileged' = 'dev') => ({ Authorization: `Bearer ${who === 'unprivileged' ? unprivilegedToken : world.tokens[who]}` });
  const upload = async (scope: 'project' | 'workspace' = 'project') => {
    const body = png(++seq);
    const path = scope === 'project' ? '/api/projects/web/thread-images' : '/api/thread-images';
    const created = data<{ id: string }>(await request(server).post(path).set({ ...auth(), 'content-type': 'image/png' }).send(body).expect(201));
    return { id: created.id, body };
  };
  const projectThread = async (slug = 'web') => data<{ id: string }>(
    await request(server).post(`/api/projects/${slug}/threads`).set(auth()).send({
      repoId: world.repoId, feature: `image-read-${++seq}`, title: `Image read ${seq}`, backend: { kind: 'native', model: 'm1' },
    }).expect(201),
  ).id;
  const workspaceThread = async () => data<{ id: string }>(
    await request(server).post('/api/threads').set(auth('dev')).send({
      title: `Workspace image read ${++seq}`, backend: { kind: 'native', model: 'm1' },
    }).expect(201),
  ).id;
  const attach = async (threadId: string, imageId: string, scope: 'project' | 'workspace' = 'project', who: 'root' | 'dev' = 'dev') => {
    const path = scope === 'project' ? `/api/projects/web/threads/${threadId}/messages` : `/api/threads/${threadId}/messages`;
    await request(server).post(path).set(auth(who)).send({ text: 'image', imageIds: [imageId], clientMessageId: `read-${++seq}` }).expect(201);
  };
  const readProject = (slug: string, threadId: string, imageId: string, who: 'root' | 'dev' = 'dev') =>
    request(server).get(`/api/projects/${slug}/threads/${threadId}/images/${imageId}`).set(auth(who));
  const readWorkspace = (threadId: string, imageId: string, who: 'root' | 'dev' | 'outsider' | 'unprivileged' = 'dev') =>
    request(server).get(`/api/threads/${threadId}/images/${imageId}`).set(auth(who));

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-image-read-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    const noAccess = await prisma.user.create({ data: { email: 'thread-image-no-access@koda.test', passwordHash: TEST_PASSWORD_HASH } });
    unprivilegedToken = await loginToken(server, noAccess.email);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    await insertRunner(prisma, { capabilities: THREAD_CAPS, protocolVersion: 4 });
  }, TIMEOUT);

  afterAll(async () => {
    try { await app?.close(); } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR']; else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED']; else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('AC-1: project image read returns the exact stored bytes and stored MIME type', async () => {
    const threadId = await projectThread(); const image = await upload(); await attach(threadId, image.id);
    const response = await readProject('web', threadId, image.id).expect(200);
    expect(Buffer.from(response.body)).toEqual(image.body);
    expect(response.headers['content-type']).toBe('image/png');
  });

  it('AC-2: project image response has safe inline and private-cache headers', async () => {
    const threadId = await projectThread(); const image = await upload(); await attach(threadId, image.id);
    const response = await readProject('web', threadId, image.id).expect(200);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-disposition']).toBe('inline');
    expect(response.headers['cache-control']).toBe('private, max-age=86400');
  });

  it('AC-3: an image attached to another thread is hidden as imageNotFound', async () => {
    const attachedThread = await projectThread(); const otherThread = await projectThread();
    const image = await upload(); await attach(attachedThread, image.id);
    const response = await readProject('web', otherThread, image.id).expect(404);
    expect(response.body.message).toContain('Image not found');
  });

  it('AC-4: an unattached image is hidden as imageNotFound', async () => {
    const threadId = await projectThread(); const image = await upload();
    const response = await readProject('web', threadId, image.id).expect(404);
    expect(response.body.message).toContain('Image not found');
  });

  it('AC-5: an expired attached image answers imageExpired with 410', async () => {
    const threadId = await projectThread(); const image = await upload(); await attach(threadId, image.id);
    await prisma.chatImage.update({ where: { id: image.id }, data: { expiredAt: new Date() } });
    const response = await readProject('web', threadId, image.id).expect(410);
    expect(response.body.message).toContain('Image expired');
  });

  it('AC-6: a foreign project slug hides a project thread like its message list does', async () => {
    const threadId = await projectThread(); const image = await upload(); await attach(threadId, image.id);
    const messages = await request(server).get(`/api/projects/ops/threads/${threadId}/messages`).set(auth('root')).expect(404);
    const imageRead = await readProject('ops', threadId, image.id, 'root').expect(404);
    expect(imageRead.body).toMatchObject({ ret: messages.body.ret, message: messages.body.message });
  });

  it("AC-7: workspace image read returns bytes to the caller holding workspace read", async () => {
    const threadId = await workspaceThread(); const image = await upload('workspace'); await attach(threadId, image.id, 'workspace');
    const response = await readWorkspace(threadId, image.id).expect(200);
    expect(Buffer.from(response.body)).toEqual(image.body);
    expect(response.headers['content-type']).toBe('image/png');
  });

  it("AC-8: another user's workspace image answers the same 404 as the message list", async () => {
    const threadId = await workspaceThread(); const image = await upload('workspace'); await attach(threadId, image.id, 'workspace');
    const messages = await request(server).get(`/api/threads/${threadId}/messages`).set(auth('root')).expect(404);
    const imageRead = await readWorkspace(threadId, image.id, 'root').expect(404);
    expect(imageRead.body).toMatchObject({ ret: messages.body.ret, message: messages.body.message });
  });

  it('AC-9: workspace image read without thread.workspace.read answers 403', async () => {
    const threadId = await workspaceThread(); const image = await upload('workspace'); await attach(threadId, image.id, 'workspace');
    const response = await readWorkspace(threadId, image.id, 'unprivileged');
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.ret).not.toBe(0);
  });
});
