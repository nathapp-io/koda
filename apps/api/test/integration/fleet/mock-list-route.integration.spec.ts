import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-approval-manage: the route that lists a project's mocks — paging, each filter, the project fence, the
 * permission and the refusal of a malformed query.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-list-route.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, resetThrottle, data, loginToken, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

interface Item { id: string; title: string; openComments: number; ticketRef: string | null; threadTitle: string }
interface List { items: Item[]; total: number; page: number; limit: number }

/** The mocks of `web`, oldest first: `Mock 00` to `Mock 59`. */
const COUNT = 60;
const title = (n: number) => `Mock ${String(n).padStart(2, '0')}`;
const titles = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => title(from - i));

describeIntegration('mock list route (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let noMockReadToken: string;
  let ticketId: string;
  let foreignTicketId: string;

  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const get = (query: string, token = world.tokens.viewer) => request(server).get(`/api/projects/web/mocks${query}`).set(as(token));
  const list = async (query = '') => data<List>(await get(query).expect(200));
  const found = async (query: string) => (await list(query)).items.map((item) => item.title);

  const newThread = async (projectId: string, createdById: string, forTicket: string | null = null) => (await prisma.chatThread.create({
    data: {
      projectId, kind: forTicket ? 'REPO' : 'PROJECT', title: 'Screens', ticketId: forTicket, createdById,
      backend: { kind: 'native', model: 'm1' }, skills: [],
    },
  })).id;

  const newTicket = async (projectId: string) => (await prisma.ticket.create({
    data: { projectId, number: 7, type: 'ENHANCEMENT', title: 'Inbox', createdByUserId: world.ids.dev },
  })).id;

  const newMock = async (projectId: string, threadId: string, n: number, over: Record<string, unknown> = {}) => (
    await prisma.mock.create({
      data: {
        projectId, threadId, title: title(n), slug: `mock-${n}`, createdByType: 'USER', createdById: world.ids.dev,
        latestVersion: 1, updatedAt: new Date(Date.UTC(2026, 0, 1, 0, n)), ...over,
      },
    })
  ).id;

  const newComment = (mockId: string, over: Record<string, unknown> = {}) => prisma.mockComment.create({
    data: { mockId, version: 1, authorType: 'USER', authorId: world.ids.dev, body: 'Make it blue', ...over },
  });

  const resolved = () => ({ resolvedAt: new Date(), resolvedByType: 'USER', resolvedById: world.ids.dev });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);

    await prisma.role.create({ data: { key: 'no-mock-read', name: 'No mock read', scope: 'PROJECT', permissions: ['project.read', 'thread.read'] } });
    const member = await prisma.user.create({ data: { email: 'mei@koda.test', name: 'Mei', passwordHash: TEST_PASSWORD_HASH } });
    await grantBaseline(prisma, { type: 'USER', id: member.id });
    await grantRole(prisma, { type: 'USER', id: member.id }, 'no-mock-read', world.projectId);
    resetThrottle(app);
    noMockReadToken = await loginToken(server, 'mei@koda.test');

    ticketId = await newTicket(world.projectId);
    foreignTicketId = await newTicket(world.opsProjectId);
    const threadId = await newThread(world.projectId, world.ids.dev);
    const extras: Record<number, Record<string, unknown>> = {
      1: { status: 'ARCHIVED' },
      2: { approvedVersion: 1, approvedByType: 'USER', approvedById: world.ids.dev, approvedAt: new Date() },
      // A mock takes its ticket from its thread.
      3: { ticketId, threadId: await newThread(world.projectId, world.ids.dev, ticketId) },
    };
    for (let n = 0; n < COUNT; n += 1) {
      const id = await newMock(world.projectId, threadId, n, extras[n]);
      if (n === 4) {
        await newComment(id);
        await newComment(id);
      }
      if (n === 5) await newComment(id, resolved());
      if (n === 6) await newComment(id, { deletedAt: new Date() });
      // An open reply does not count: only a top-level comment opens a mock.
      if (n === 7) {
        const parent = await newComment(id, resolved());
        await newComment(id, { parentId: parent.id });
      }
    }
    await newMock(world.opsProjectId, await newThread(world.opsProjectId, world.ids.root), 99, { ticketId: foreignTicketId });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => resetThrottle(app));

  it('pages all 60 mocks of the project, most recently updated first', async () => {
    const first = await list('?status=all');
    const second = await list('?status=all&page=2');

    expect(first).toMatchObject({ total: 60, page: 1, limit: 50 });
    expect(second).toMatchObject({ total: 60, page: 2, limit: 50 });
    expect([...first.items, ...second.items].map((item) => item.title)).toEqual(titles(59, 0));
    expect((await list('?status=all&page=3')).items).toEqual([]);
    expect(await list('?limit=2&page=2')).toMatchObject({ total: 59, page: 2, limit: 2 });
  });

  it('answers the fields of a list item and no more', async () => {
    const [item] = (await list(`?ticketId=${ticketId}`)).items;

    expect(item).toEqual({
      id: expect.any(String), title: title(3), slug: 'mock-3', status: 'ACTIVE', latestVersion: 1, approvedVersion: null,
      threadId: expect.any(String), threadTitle: 'Screens', ticketId, ticketRef: 'WEB-7', openComments: 0,
      updatedAt: '2026-01-01T00:03:00.000Z',
    });
  });

  it('filters by status, approval, open comments and ticket', async () => {
    expect((await list()).total).toBe(59);
    expect((await list('?status=active')).total).toBe(59);
    expect(await found('?status=archived')).toEqual([title(1)]);
    expect(await found('?approved=true')).toEqual([title(2)]);
    expect((await list('?approved=false')).total).toBe(58);
    expect(await found('?openComments=true')).toEqual([title(4)]);
    expect((await list('?openComments=true')).items[0]?.openComments).toBe(2);
    expect(await found(`?ticketId=${ticketId}`)).toEqual([title(3)]);
    expect(await found(`?ticketId=${ticketId}&status=archived`)).toEqual([]);
  });

  it("answers an empty list for another project's ticket", async () => {
    expect(await list(`?ticketId=${foreignTicketId}&status=all`)).toEqual({ items: [], total: 0, page: 1, limit: 50 });
  });

  it('refuses a malformed query with 400', async () => {
    for (const query of ['?status=deleted', '?approved=yes', '?openComments=false', '?page=0', '?limit=51', '?status=all&status=all']) {
      const res = await get(query);
      expect([query, res.status, res.body.message]).toEqual([query, 400, expect.stringContaining('Invalid mock request')]);
    }
  });

  it('answers 403 without mock.read and to an outsider', async () => {
    await get('', noMockReadToken).expect(403);
    await get('', world.tokens.outsider).expect(403);
  });
});
