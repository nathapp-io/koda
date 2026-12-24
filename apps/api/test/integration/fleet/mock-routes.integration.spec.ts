import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mocks-core: the HTTP read routes of a thread's mocks — permission, project and thread visibility, and the headers
 * that keep model-written HTML from ever being served as a page.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-routes.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MocksService, Published } from '../../../src/fleet/mocks/mocks.service';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, loginToken, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>one</p></body></html>';
const HTML_2 = '<!doctype html><html><body><p>two é</p></body></html>';

describeIntegration('mock read routes (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let svc: MocksService;
  let noMockReadToken: string;
  let artifactDir: string;
  let threadId: string;
  let calls = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];

  const auth = (token: string = world.tokens.dev) => ({ Authorization: `Bearer ${token}` });
  const get = (path: string, token?: string) => request(server).get(`/api/projects/${path}`).set(auth(token));
  const content = (mockId: string, version: number | string, token?: string, slug = 'web') =>
    get(`${slug}/mocks/${mockId}/versions/${version}/content`, token).buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });

  const newThread = async (kind = 'PROJECT') => (await prisma.chatThread.create({
    data: {
      projectId: world.projectId, kind, title: 'Mocks', createdById: world.ids.dev,
      backend: { kind: 'native', model: 'm1' }, skills: [],
    },
  })).id;

  const publish = (input: { title: string; html: string; mockId?: string; note?: string }, inThread = threadId): Promise<Published> => {
    const actor = { type: 'USER' as const, id: world.ids.dev };
    const toolCallId = `route-call-${++calls}`;
    return withTestActor(actor, () => svc.publish(actor, { threadId: inThread, projectId: world.projectId, jobId: 'routes-job', toolCallId }, input));
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-routes-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    svc = app.get(MocksService, { strict: false });

    await prisma.role.create({ data: { key: 'no-mock-read', name: 'No mock read', scope: 'PROJECT', permissions: ['project.read', 'thread.read'] } });
    const member = await prisma.user.create({ data: { email: 'no-mock-read@koda.test', passwordHash: TEST_PASSWORD_HASH } });
    await grantBaseline(prisma, { type: 'USER', id: member.id });
    await grantRole(prisma, { type: 'USER', id: member.id }, 'no-mock-read', world.projectId);
    noMockReadToken = await loginToken(server, member.email);
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR'];
      else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    threadId = await newThread();
  });

  afterEach(async () => {
    await prisma.mock.deleteMany({});
  });

  it("lists a thread's mocks with their versions for a member holding mock.read", async () => {
    const { mockId } = await publish({ title: 'Inbox row', html: HTML, note: 'first' });
    await publish({ title: 'Inbox row', html: HTML_2, mockId, note: 'second' });

    const res = await get(`web/threads/${threadId}/mocks`).expect(200);

    const listed = data<Record<string, unknown>[]>(res);
    expect(listed).toEqual([{
      id: mockId, title: 'Inbox row', slug: 'inbox-row', status: 'ACTIVE', latestVersion: 2, threadId, ticketId: null,
      updatedAt: expect.any(String), openComments: 0, unsentComments: 0, threadArchived: false, threadTurnOpen: false,
      approvedVersion: null, approvedAt: null, approvedBy: null, targetRepoIds: [],
      versions: [
        { version: 2, bytes: Buffer.byteLength(HTML_2), note: 'second', toolCallId: expect.any(String), createdAt: expect.any(String), expired: false },
        { version: 1, bytes: Buffer.byteLength(HTML), note: 'first', toolCallId: expect.any(String), createdAt: expect.any(String), expired: false },
      ],
    }]);

    const one = await get(`web/mocks/${mockId}`).expect(200);
    expect(data(one)).toEqual(listed[0]);
  });

  it('answers 403 without mock.read on all three routes', async () => {
    const { mockId } = await publish({ title: 'Inbox row', html: HTML });

    await get(`web/threads/${threadId}/mocks`, noMockReadToken).expect(403);
    await get(`web/mocks/${mockId}`, noMockReadToken).expect(403);
    await content(mockId, 1, noMockReadToken).expect(403);
  });

  it('answers 404 for a mock or thread of another project', async () => {
    const { mockId } = await publish({ title: 'Inbox row', html: HTML });
    const root = world.tokens.root;

    const one = await get(`ops/mocks/${mockId}`, root).expect(404);
    expect(one.body.message).toContain('Mock not found');
    await content(mockId, 1, root, 'ops').expect(404);
    const list = await get(`ops/threads/${threadId}/mocks`, root).expect(404);
    expect(list.body.message).toContain('Thread not found');
  });

  it('serves content as application/octet-stream, attachment, nosniff, private cache', async () => {
    const { mockId } = await publish({ title: 'Inbox row', html: HTML_2 });

    const res = await content(mockId, 1).expect(200);

    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toBe('attachment; filename="inbox-row-v1.html"');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('private, max-age=86400');
    expect(res.headers['content-length']).toBe(String(Buffer.byteLength(HTML_2)));
    expect((res.body as Buffer).toString('utf8')).toBe(HTML_2);
  });

  it('keeps a hostile title out of the content file name', async () => {
    const { mockId } = await publish({ title: 'a"; filename=x.svg\r\n<b>/../é', html: HTML });

    const res = await content(mockId, 1).expect(200);

    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="[a-z0-9-]+-v1\.html"$/);
  });

  it('answers 410 mocks.versionExpired for a pruned version and 404 for a version that never existed', async () => {
    const { mockId } = await publish({ title: 'Inbox row', html: HTML });
    await prisma.mockVersion.updateMany({ where: { mockId, version: 1 }, data: { expiredAt: new Date() } });

    const expired = await content(mockId, 1).expect(410);
    expect(expired.headers['content-disposition']).toBeUndefined();
    expect(JSON.parse((expired.body as Buffer).toString('utf8')).message).toContain('Mock version expired');
    await content(mockId, 7).expect(404);
  });

  it.each(['0', '-1', '1.5', 'abc', '01', '99999999999'])('answers 400 for the version %s', async (version) => {
    const { mockId } = await publish({ title: 'Inbox row', html: HTML });

    const res = await content(mockId, version).expect(400);
    expect(JSON.parse((res.body as Buffer).toString('utf8')).message).toContain('version');
  });

  it('answers 404 for a mock whose thread the caller cannot see', async () => {
    // A WORKSPACE thread is its creator's own: the project scope never shows it.
    const hidden = await newThread('WORKSPACE');
    const { mockId } = await publish({ title: 'Inbox row', html: HTML }, hidden);
    const root = world.tokens.root;

    const one = await get(`web/mocks/${mockId}`, root).expect(404);
    expect(one.body.message).toContain('Mock not found');
    await content(mockId, 1, root).expect(404);
    await get(`web/threads/${hidden}/mocks`, root).expect(404);
  });
});
