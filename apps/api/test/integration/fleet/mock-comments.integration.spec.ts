import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-comments: `MockCommentsService` against PostgreSQL — the limit race only a row lock decides, soft delete,
 * the cascade from the mock row, the queries behind the list and counts, and the audit entries.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-comments.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MOCK_COMMENT_LIMITS } from '../../../src/fleet/mocks/mock-comment-rules';
import { MockCommentsService } from '../../../src/fleet/mocks/mock-comments.service';
import { MocksService } from '../../../src/fleet/mocks/mocks.service';
import { PrismaMockCommentRepository } from '../../../src/fleet/mocks/prisma-mock-comment.repository';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const ANCHOR = { selector: 'body > div:nth-of-type(1)', text: 'Send', x: 0.5, y: 0.25, frameWidth: 800 };

describeIntegration('fleet mock comments service (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let svc: MockCommentsService;
  let mockId: string;
  let threadId: string;
  let artifactDir: string;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];

  const actor = () => ({ type: 'USER' as const, id: world.ids.dev });
  const asDev = <T>(fn: () => Promise<T>) => withTestActor(actor(), fn);
  const add = (body: string, over: { parentId?: string; anchor?: unknown } = {}) =>
    asDev(() => svc.create(actor(), { kind: 'project', projectId: world.projectId }, mockId, { version: 1, body, ...over }));
  const list = () => asDev(() => svc.list({ kind: 'project', projectId: world.projectId }, mockId));

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-comments-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, listen: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    svc = app.get(MockCommentsService, { strict: false });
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
    const thread = await prisma.chatThread.create({
      data: {
        projectId: world.projectId, kind: 'PROJECT', title: 'Mocks', createdById: world.ids.dev,
        backend: { kind: 'native', model: 'm1' }, skills: [],
      },
    });
    const mock = await prisma.mock.create({
      data: {
        projectId: world.projectId, threadId: thread.id, title: 'Inbox row', slug: 'inbox-row',
        createdByType: 'USER', createdById: world.ids.dev, latestVersion: 1,
      },
    });
    mockId = mock.id;
    threadId = thread.id;
    await prisma.mockVersion.create({
      data: {
        mockId, version: 1, storageKey: `mocks/${mockId}/1`, bytes: 1, sha256: 'x',
        createdByType: 'USER', createdById: world.ids.dev,
      },
    });
  });

  afterEach(async () => {
    await prisma.mock.deleteMany({});
  });

  it('two concurrent creates at 499 comments leave exactly 500', async () => {
    await prisma.mockComment.createMany({
      data: Array.from({ length: MOCK_COMMENT_LIMITS.perMock - 1 }, () => ({
        mockId, version: 1, authorType: 'USER', authorId: world.ids.dev, body: 'filler',
      })),
    });

    const results = await Promise.allSettled([add('one'), add('two')]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { prefix: 'mocks.commentTooMany' } });
    expect(await prisma.mockComment.count({ where: { mockId } })).toBe(MOCK_COMMENT_LIMITS.perMock);
  });

  it('stores an anchor or none, and lists comments and replies oldest first', async () => {
    const first = await add('first', { anchor: ANCHOR });
    const second = await add('second');
    const replyA = await add('a', { parentId: first.id });
    const replyB = await add('b', { parentId: first.id });

    const listed = await list();

    expect(listed.map((c) => [c.id, c.anchor])).toEqual([[first.id, ANCHOR], [second.id, null]]);
    expect(listed[0].replies.map((r) => r.id)).toEqual([replyA.id, replyB.id]);
  });

  it('a delete is soft and cascades nothing; deleting the mock row cascades the comments', async () => {
    const parent = await add('parent');
    await add('reply', { parentId: parent.id });

    await asDev(() => svc.remove(actor(), { kind: 'project', projectId: world.projectId }, parent.id, { canComment: true }));

    expect(await prisma.mockComment.count({ where: { mockId } })).toBe(2);
    expect(await list()).toEqual([expect.objectContaining({ id: parent.id, deleted: true, body: '' })]);

    await prisma.mock.delete({ where: { id: mockId } });
    expect(await prisma.mockComment.count({ where: { mockId } })).toBe(0);
  });

  it('counts, sends and audits without writing a body to the audit log', async () => {
    const sent = await add('secret-one');
    const unsent = await add('secret-two');
    const resolved = await add('secret-three');
    await asDev(() => svc.setResolved(actor(), { kind: 'project', projectId: world.projectId }, resolved.id, true));
    await asDev(() => svc.markSent([{ id: sent.id, sendSeq: 0 }], 'message-1', new Date()));

    const counts = await asDev(() => svc.counts({ kind: 'project', projectId: world.projectId }, [mockId]));
    expect(counts.get(mockId)).toEqual({ open: 2, unsent: 1 });
    expect((await asDev(() => svc.openUnsent({ kind: 'project', projectId: world.projectId }, mockId, 10))).map((c) => c.id)).toEqual([unsent.id]);
    const entries = await prisma.auditEntry.findMany({ where: { key: 'mock.comment', resourceId: resolved.id } });
    expect(entries).toHaveLength(2);
    expect(JSON.stringify(entries)).not.toContain('secret-');
  });

  const row = (version: number, over: Record<string, unknown> = {}) =>
    prisma.mockComment.create({ data: { mockId, version, authorType: 'USER', authorId: world.ids.dev, body: 'x', ...over } });

  it('protects only the versions of open top-level comments', async () => {
    const repo = app.get(PrismaMockCommentRepository, { strict: false });
    await row(1);
    await row(1);
    const resolved = await row(2, { resolvedAt: new Date() });
    await row(3, { deletedAt: new Date() });
    await row(4, { parentId: resolved.id });
    await row(5);

    expect((await asDev(() => repo.findProtectedVersions(mockId))).sort()).toEqual([1, 5]);
  });

  it('a publish past 50 versions keeps the oldest one with an open comment and prunes the next oldest', async () => {
    const mocks = app.get(MocksService, { strict: false });
    const publish = (n: number) => asDev(() => mocks.publish(
      actor(),
      { threadId, projectId: world.projectId, jobId: 'prune-job', toolCallId: `prune-${n}` },
      { title: 'Pruned', html: `<!doctype html><html><body><p>${n}</p></body></html>`, mockId: published },
    ));
    let published: string | undefined;
    ({ mockId: published } = await publish(1));
    for (let n = 2; n <= 50; n += 1) await publish(n);
    await row(1, { mockId: published });

    await publish(51);

    const expired = await prisma.mockVersion.findMany({ where: { mockId: published, expiredAt: { not: null } } });
    expect(expired.map((v) => v.version)).toEqual([2]);
  }, 120_000);

  it('does not load a deleted top-level comment that has no undeleted reply', async () => {
    const repo = app.get(PrismaMockCommentRepository, { strict: false });
    const gone = new Date();
    const live = await row(1);
    const kept = await row(1, { deletedAt: gone });
    await row(1, { parentId: kept.id });
    await row(1, { deletedAt: gone });
    const emptied = await row(1, { deletedAt: gone });
    await row(1, { parentId: emptied.id, deletedAt: gone });

    expect((await asDev(() => repo.listThreads(mockId))).map((c) => c.id)).toEqual([live.id, kept.id]);
  });
});
