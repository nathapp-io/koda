import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-approval-manage: the routes that rename, archive, restore and delete a mock, and a manager's delete of
 * another author's comment — permission, the creator-only rule, the thread read rule, and what a delete leaves.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-manage-routes.integration.spec.ts
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MocksService } from '../../../src/fleet/mocks/mocks.service';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, resetThrottle, data, loginToken, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>one</p></body></html>';

describeIntegration('mock manage routes (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let mocks: MocksService;
  let artifactDir: string;
  let adminToken: string;
  let adminId: string;
  let threadId: string;
  let mockId: string;
  let calls = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];

  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = (id = mockId, slug = 'web') => `/api/projects/${slug}/mocks/${id}`;
  const rename = (token: string, title: unknown, id = mockId) => request(server).patch(base(id)).set(as(token)).send({ title } as object);
  const archive = (token: string, id = mockId) => request(server).post(`${base(id)}/archive`).set(as(token));
  const restore = (token: string, id = mockId) => request(server).post(`${base(id)}/restore`).set(as(token));
  const remove = (token: string, id = mockId, slug = 'web') => request(server).delete(base(id, slug)).set(as(token));
  const content = (token: string, version: number) => request(server).get(`${base()}/versions/${version}/content`).set(as(token));
  const comment = async (token: string, id = mockId) => data<{ id: string }>(
    await request(server).post(`${base(id)}/comments`).set(as(token)).send({ version: 1, body: 'Make it blue' }).expect(201),
  ).id;
  const removeComment = (token: string, commentId: string, id = mockId) =>
    request(server).delete(`${base(id)}/comments/${commentId}`).set(as(token));
  const row = (id = mockId) => prisma.mock.findUnique({ where: { id } });
  const summaries = async (id = mockId) => (await prisma.auditEntry.findMany({
    where: { key: 'mock.manage', resourceType: 'mock', resourceId: id }, orderBy: { createdAt: 'asc' },
  })).map((entry) => entry.summary);
  /** The stored objects of one mock, by the artifact store's layout `mocks/<id>/<version>`. */
  const stored = (id = mockId): string[] => {
    try {
      return readdirSync(join(artifactDir, 'mocks', id)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };

  const newThread = async (createdById: string, kind = 'PROJECT') => (await prisma.chatThread.create({
    data: {
      projectId: world.projectId, kind, title: 'Mocks', createdById,
      backend: { kind: 'native', model: 'm1' }, skills: [],
    },
  })).id;

  const write = (title: string, inThread: string, html: string, id?: string) => {
    const actor = { type: 'USER' as const, id: world.ids.dev };
    const call = { threadId: inThread, projectId: world.projectId, jobId: 'manage-job', toolCallId: `manage-call-${++calls}` };
    return withTestActor(actor, () => mocks.publish(actor, call, { title, html, mockId: id }));
  };
  /** Two versions of one mock. */
  const publish = async (title: string, inThread = threadId) => {
    const first = await write(title, inThread, HTML);
    return (await write(title, inThread, HTML.replace('one', 'two'), first.mockId)).mockId;
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-manage-routes-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    mocks = app.get(MocksService, { strict: false });

    const admin = await prisma.user.create({ data: { email: 'mei@koda.test', name: 'Mei', passwordHash: TEST_PASSWORD_HASH } });
    await grantBaseline(prisma, { type: 'USER', id: admin.id });
    await grantRole(prisma, { type: 'USER', id: admin.id }, 'project-admin', world.projectId);
    adminId = admin.id;
    resetThrottle(app);
    adminToken = await loginToken(server, 'mei@koda.test');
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
    resetThrottle(app);
    threadId = await newThread(world.ids.dev);
    mockId = await publish('Inbox row');
  });

  afterEach(async () => {
    await prisma.mock.deleteMany({});
  });

  it('lets a project admin rename, archive, restore and delete a mock', async () => {
    const renamed = data<Record<string, unknown>>(await rename(adminToken, '  Sidebar  ').expect(200));
    expect(renamed).toMatchObject({ id: mockId, title: 'Sidebar', slug: 'inbox-row' });

    for (const _ of [1, 2]) {
      expect(data(await archive(adminToken).expect(200))).toMatchObject({ id: mockId, status: 'ARCHIVED' });
    }
    await rename(adminToken, 'Other').expect(409);
    for (const _ of [1, 2]) {
      expect(data(await restore(adminToken).expect(200))).toMatchObject({ id: mockId, status: 'ACTIVE' });
    }
    await remove(adminToken).expect(204);

    expect(await row()).toBeNull();
    expect(await summaries()).toEqual([
      'renamed inbox-row', 'archived inbox-row', 'restored inbox-row', 'deleted inbox-row (2 versions)',
    ]);
  });

  it('answers 400 for a title that cannot be one', async () => {
    for (const title of [undefined, null, 1, '', '   ', 'a'.repeat(121), 'a\nb', '\u200d']) {
      const res = await rename(adminToken, title);
      expect([title, res.status]).toEqual([title, 400]);
    }
    expect(await row()).toMatchObject({ title: 'Inbox row' });
  });

  it('lets a developer manage a mock of a thread they created, and no other', async () => {
    const others = await publish('Admin row', await newThread(adminId));

    await rename(world.tokens.dev, 'x', others).expect(403);
    await archive(world.tokens.dev, others).expect(403);
    await restore(world.tokens.dev, others).expect(403);
    await remove(world.tokens.dev, others).expect(403);
    expect(await row(others)).toMatchObject({ title: 'Admin row', status: 'ACTIVE' });
    expect(stored(others)).toEqual(['1', '2']);

    await rename(world.tokens.dev, 'Mine').expect(200);
    await archive(world.tokens.dev).expect(200);
    await restore(world.tokens.dev).expect(200);
    await remove(world.tokens.dev).expect(204);
    expect(await row()).toBeNull();
  });

  it('answers 403 for a viewer and an outsider, and 404 for a hidden thread and another project', async () => {
    for (const token of [world.tokens.viewer, world.tokens.outsider]) {
      await rename(token, 'x').expect(403);
      await archive(token).expect(403);
      await restore(token).expect(403);
      await remove(token).expect(403);
    }
    const hidden = await publish('Hidden', await newThread(world.ids.root, 'WORKSPACE'));

    await remove(world.tokens.root, hidden).expect(404);
    await archive(world.tokens.root, hidden).expect(404);
    await remove(world.tokens.root, mockId, 'ops').expect(404);

    expect(await row()).toMatchObject({ status: 'ACTIVE' });
    expect(await row(hidden)).toMatchObject({ status: 'ACTIVE' });
  });

  it('aims a mock at repositories of its thread, and refuses anything else', async () => {
    await prisma.threadWorktree.create({
      data: { threadId, repoId: world.repoId, feature: 'aim', baseRef: 'trunk', specPath: '.nax/features/aim/spec.md' },
    });
    const aim = (token: string, body: object, id = mockId) => request(server).put(`${base(id)}/targets`).set(as(token)).send(body);

    const aimed = data<Record<string, unknown>>(await aim(world.tokens.dev, { repoIds: [world.repoId] }).expect(200));
    expect(aimed).toMatchObject({ id: mockId, targetRepoIds: [world.repoId] });
    await aim(adminToken, { repoIds: [world.repoId] }).expect(200);
    for (const body of [{}, { repoIds: null }, { repoIds: world.repoId }, { repoIds: [1] }, { repoIds: ['gone'] },
      { repoIds: [''] }, { repoIds: [world.repoId, world.repoId] }]) {
      const res = await aim(adminToken, body);
      expect([body, res.status]).toEqual([body, 400]);
    }
    expect(await row()).toMatchObject({ targetRepoIds: [world.repoId] });
    expect(data(await aim(adminToken, { repoIds: [] }).expect(200))).toMatchObject({ targetRepoIds: [] });
    expect(await summaries()).toEqual(['set targets of inbox-row (1)', 'set targets of inbox-row (0)']);

    await aim(world.tokens.viewer, { repoIds: [] }).expect(403);
    const others = await publish('Admin row', await newThread(adminId));
    await aim(world.tokens.dev, { repoIds: [] }, others).expect(403);
    await archive(adminToken).expect(200);
    await aim(adminToken, { repoIds: [world.repoId] }).expect(409);
  });

  it('leaves no row, comment or stored object of a deleted mock', async () => {
    await comment(adminToken);
    await content(adminToken, 1).expect(200);
    expect(stored()).toEqual(['1', '2']);

    await remove(adminToken).expect(204);

    await content(adminToken, 1).expect(404);
    expect(stored()).toEqual([]);
    expect(await prisma.mockVersion.count({ where: { mockId } })).toBe(0);
    expect(await prisma.mockComment.count({ where: { mockId } })).toBe(0);
    await remove(adminToken).expect(404);
  });

  it('never leaves a version or an object behind a delete that races a publish', async () => {
    for (let round = 0; round < 6; round += 1) {
      resetThrottle(app);
      const id = round === 0 ? mockId : await publish(`Race ${round}`);
      const publishing = () => write('Race', threadId, HTML.replace('one', 'three'), id)
        .then(() => 'stored', (error: { prefix?: string }) => error.prefix);
      // Both orders of starting, so the lock is contended from either side.
      const [outcome, res] = round % 2 === 0
        ? await Promise.all([publishing(), remove(adminToken, id).then((r) => r)])
        : await Promise.all([remove(adminToken, id).then((r) => r), publishing()]).then(([r, p]) => [p, r] as const);

      expect(['stored', 'mocks.notFound']).toContain(outcome);
      expect(res).toMatchObject({ status: 204 });
      expect(await row(id)).toBeNull();
      expect(await prisma.mockVersion.count({ where: { mockId: id } })).toBe(0);
      expect(stored(id)).toEqual([]);
    }
  });

  it('never leaves a comment behind a delete that races a comment', async () => {
    for (let round = 0; round < 6; round += 1) {
      resetThrottle(app);
      const id = round === 0 ? mockId : await publish(`Comment race ${round}`);
      const commenting = () => request(server).post(`${base(id)}/comments`).set(as(adminToken))
        .send({ version: 1, body: 'Make it blue' }).then((r) => r);
      const removing = () => remove(adminToken, id).then((r) => r);
      // Both orders of starting, so the lock is contended from either side.
      const [commented, removed] = round % 2 === 0
        ? await Promise.all([commenting(), removing()])
        : await Promise.all([removing(), commenting()]).then(([r, c]) => [c, r] as const);

      expect([201, 404]).toContain(commented.status);
      expect(removed.status).toBe(204);
      expect(await row(id)).toBeNull();
      expect(await prisma.mockComment.count({ where: { mockId: id } })).toBe(0);
    }
  });

  it("lets a manager delete another author's comment, and nobody else", async () => {
    const byAdmin = await comment(adminToken);
    const byDev = await comment(world.tokens.dev);

    await removeComment(world.tokens.viewer, byDev).expect(403);
    await removeComment(adminToken, byDev).expect(204);
    // The developer created the thread, so their own-row key covers the admin's comment.
    await removeComment(world.tokens.dev, byAdmin).expect(204);
    expect(await prisma.mockComment.count({ where: { mockId, deletedAt: null } })).toBe(0);

    const others = await publish('Admin row', await newThread(adminId));
    const kept = await comment(adminToken, others);
    const res = await removeComment(world.tokens.dev, kept, others).expect(403);
    expect(res.body.message).toContain('Only its author');
    expect(await prisma.mockComment.count({ where: { mockId: others, deletedAt: null } })).toBe(1);
  });
});
