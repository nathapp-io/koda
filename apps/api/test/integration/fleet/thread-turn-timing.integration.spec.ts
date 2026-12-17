import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { fixtureDb } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('thread turn timing message listings (PG, US-001)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let artifactDir: string;
  let sequence = 0;
  const oldArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const oldThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];
  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const projectThread = async () => data<{ id: string }>(await request(server)
    .post('/api/projects/web/threads').set(auth()).send({ repoId: world.repoId, feature: `timing-${++sequence}`, title: 'Timing', backend: { kind: 'native', model: 'm1' } }).expect(201));
  const workspaceThread = async () => data<{ id: string }>(await request(server)
    .post('/api/threads').set(auth()).send({ title: `Timing ${++sequence}`, backend: { kind: 'native', model: 'm1' } }).expect(201));
  const insertMessages = async (threadId: string) => {
    const firstTextAt = new Date('2026-12-17T10:00:03.200Z');
    const turnEndedAt = new Date('2026-12-17T10:00:41.000Z');
    await prisma.chatMessage.create({ data: { threadId, seq: 1, role: 'user', authorUserId: world.ids.dev, content: 'question', status: 'complete' } });
    await prisma.chatMessage.create({ data: { threadId, seq: 2, role: 'assistant', content: 'answer', status: 'complete', firstTextAt, turnEndedAt, createdAt: new Date('2026-12-17T10:00:00.000Z') } });
    await prisma.chatMessage.create({ data: { threadId, seq: 3, role: 'assistant', content: 'tool only', status: 'complete', firstTextAt: null, turnEndedAt: null } });
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-timing-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    await insertRunner(prisma, { capabilities: { ...FLEET_CAPS, projectThreads: true, workspaceThreads: true, threadBackends: { native: ['m1'], acp: [] } }, protocolVersion: 4 });
  }, 120_000);

  afterAll(async () => {
    try { await app?.close(); } finally {
      if (oldArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR']; else process.env['FLEET_ARTIFACT_DIR'] = oldArtifactDir;
      if (oldThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED']; else process.env['FLEET_THREADS_ENABLED'] = oldThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('AC-9: project listing returns ISO timing values and nulls for untimed assistant and user messages', async () => {
    const thread = await projectThread();
    await insertMessages(thread.id);
    const response = data<{ items: Array<{ role: string; firstTextAt: string | null; turnEndedAt: string | null }> }>(
      await request(server).get(`/api/projects/web/threads/${thread.id}/messages`).set(auth()).expect(200),
    );
    expect(response.items.map(({ role, firstTextAt, turnEndedAt }) => ({ role, firstTextAt, turnEndedAt }))).toEqual([
      { role: 'user', firstTextAt: null, turnEndedAt: null },
      { role: 'assistant', firstTextAt: '2026-12-17T10:00:03.200Z', turnEndedAt: '2026-12-17T10:00:41.000Z' },
      { role: 'assistant', firstTextAt: null, turnEndedAt: null },
    ]);
  });

  it('AC-10: workspace listing returns ISO timing values', async () => {
    const thread = await workspaceThread();
    await insertMessages(thread.id);
    const response = data<{ items: Array<{ role: string; firstTextAt: string | null; turnEndedAt: string | null }> }>(
      await request(server).get(`/api/threads/${thread.id}/messages`).set(auth()).expect(200),
    );
    expect(response.items.find(({ role }) => role === 'assistant')).toMatchObject({
      firstTextAt: '2026-12-17T10:00:03.200Z', turnEndedAt: '2026-12-17T10:00:41.000Z',
    });
  });
});
