import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-comments: `MockCommentsService` against PostgreSQL — the limit race only a row lock decides, soft delete,
 * the cascade from the mock row, the queries behind the list and counts, and the audit entries.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-comments.integration.spec.ts
 */
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MOCK_COMMENT_LIMITS } from '../../../src/fleet/mocks/mock-comment-rules';
import { MockCommentsService } from '../../../src/fleet/mocks/mock-comments.service';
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

  const actor = () => ({ type: 'USER' as const, id: world.ids.dev });
  const asDev = <T>(fn: () => Promise<T>) => withTestActor(actor(), fn);
  const add = (body: string, over: { parentId?: string; anchor?: unknown } = {}) =>
    asDev(() => svc.create(actor(), world.projectId, mockId, { version: 1, body, ...over }));
  const list = () => asDev(() => svc.list(world.projectId, mockId));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, listen: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    svc = app.get(MockCommentsService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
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

    await asDev(() => svc.remove(actor(), world.projectId, parent.id));

    expect(await prisma.mockComment.count({ where: { mockId } })).toBe(2);
    expect(await list()).toEqual([expect.objectContaining({ id: parent.id, deleted: true, body: '' })]);

    await prisma.mock.delete({ where: { id: mockId } });
    expect(await prisma.mockComment.count({ where: { mockId } })).toBe(0);
  });

  it('counts, sends and audits without writing a body to the audit log', async () => {
    const sent = await add('secret-one');
    const unsent = await add('secret-two');
    const resolved = await add('secret-three');
    await asDev(() => svc.setResolved(actor(), world.projectId, resolved.id, true));
    await asDev(() => svc.markSent([sent.id], 'message-1', new Date()));

    const counts = await asDev(() => svc.counts(world.projectId, [mockId]));
    expect(counts.get(mockId)).toEqual({ open: 2, unsent: 1 });
    expect((await asDev(() => svc.openUnsent(world.projectId, mockId, 10))).map((c) => c.id)).toEqual([unsent.id]);
    const entries = await prisma.auditEntry.findMany({ where: { key: 'mock.comment', resourceId: resolved.id } });
    expect(entries).toHaveLength(2);
    expect(JSON.stringify(entries)).not.toContain('secret-');
  });
});
