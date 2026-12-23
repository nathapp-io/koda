import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-approval-manage: `PrismaMockRepository` against PostgreSQL — approval, rename, archive, delete and the
 * project's list with its filters.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-repository.integration.spec.ts
 */
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MOCK_REPOSITORY, type MockListFilter, type MockRepository } from '../../../src/fleet/mocks/mock.repository';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

describeIntegration('fleet mock repository (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let repo: MockRepository;
  let ticketId: string;
  let deletedTicketId: string;
  let ticketRef: string;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, listen: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    repo = app.get<MockRepository>(MOCK_REPOSITORY, { strict: false });
    const ticket = (number: number, deletedAt: Date | null) =>
      prisma.ticket.create({ data: { projectId: world.projectId, number, type: 'TASK', title: 'Checkout', deletedAt } });
    ticketId = (await ticket(1, null)).id;
    deletedTicketId = (await ticket(2, new Date())).id;
    const { key } = await prisma.project.findUniqueOrThrow({ where: { id: world.projectId } });
    ticketRef = `${key}-1`;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  afterEach(async () => {
    await prisma.mock.deleteMany({});
    await prisma.chatThread.deleteMany({});
  });

  const thread = (over: { title?: string; ticketId?: string; projectId?: string } = {}) =>
    prisma.chatThread.create({
      data: {
        projectId: over.projectId ?? world.projectId, kind: 'PROJECT', title: over.title ?? 'Mocks',
        ticketId: over.ticketId ?? null, createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
      },
    });

  let sequence = 0;
  /** A mock of the thread, copying its project and ticket as publishing does. */
  const mock = async (
    of: { id: string; projectId: string | null; ticketId: string | null },
    over: { status?: string; approvedVersion?: number; updatedAt?: Date; id?: string } = {},
  ) => {
    sequence += 1;
    return prisma.mock.create({
      data: {
        projectId: of.projectId as string, threadId: of.id, ticketId: of.ticketId, title: `Mock ${sequence}`,
        slug: `mock-${sequence}`, createdByType: 'USER', createdById: world.ids.dev, latestVersion: 1, ...over,
      },
    });
  };

  const comment = (mockId: string, over: { parentId?: string; resolvedAt?: Date; deletedAt?: Date } = {}) =>
    prisma.mockComment.create({
      data: { mockId, version: 1, authorType: 'USER', authorId: world.ids.dev, body: 'note', ...over },
    });

  const version = (mockId: string, number: number, expiredAt: Date | null = null) =>
    prisma.mockVersion.create({
      data: {
        mockId, version: number, storageKey: `mocks/${mockId}/${number}`, bytes: 1, sha256: 'x',
        createdByType: 'USER', createdById: world.ids.dev, expiredAt,
      },
    });

  /** A write of the repository, made as a person as every real one is. */
  const asDev = <T>(fn: () => Promise<T>) => withTestActor({ type: 'USER', id: world.ids.dev }, fn);

  const list = async (filter: MockListFilter, skip = 0, take = 50) => {
    const { rows, total } = await repo.listByProject(world.projectId, filter, skip, take);
    return { ids: rows.map((row) => row.id), rows, total };
  };

  it('sets and clears the approval of a mock', async () => {
    const { id } = await mock(await thread());
    const at = new Date('2026-01-02T03:04:05.000Z');

    await asDev(() => repo.setApproval(id, { version: 1, byType: 'USER', byId: world.ids.dev, at }));
    expect(await repo.findById(id)).toMatchObject({
      approvedVersion: 1, approvedAt: at, approvedByType: 'USER', approvedById: world.ids.dev,
    });

    await asDev(() => repo.setApproval(id, null));
    expect(await repo.findById(id)).toMatchObject({
      approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null,
    });
  });

  it('renames, archives and restores a mock', async () => {
    const { id } = await mock(await thread());

    await asDev(() => repo.setTitle(id, 'Checkout'));
    await asDev(() => repo.setStatus(id, 'ARCHIVED'));
    expect(await repo.findById(id)).toMatchObject({ title: 'Checkout', status: 'ARCHIVED' });

    await asDev(() => repo.setStatus(id, 'ACTIVE'));
    expect(await repo.findById(id)).toMatchObject({ status: 'ACTIVE' });
  });

  it('leaves expired versions out of the storage keys', async () => {
    const { id } = await mock(await thread());
    await version(id, 1, new Date());
    await version(id, 2);
    await version(id, 3);

    expect((await repo.findStorageKeys(id)).sort()).toEqual([`mocks/${id}/2`, `mocks/${id}/3`]);
  });

  it('deletes a mock with its versions and comments, and no other', async () => {
    const of = await thread();
    const gone = await mock(of);
    const kept = await mock(of);
    await version(gone.id, 1);
    await version(kept.id, 1);
    const parent = await comment(gone.id);
    await comment(gone.id, { parentId: parent.id });

    await asDev(() => repo.delete(gone.id));

    expect(await repo.findById(gone.id)).toBeNull();
    expect(await prisma.mockVersion.count({ where: { mockId: gone.id } })).toBe(0);
    expect(await prisma.mockComment.count({ where: { mockId: gone.id } })).toBe(0);
    expect(await prisma.mockVersion.count({ where: { mockId: kept.id } })).toBe(1);
  });

  it('lists by status, newest update first, and never a mock of another project', async () => {
    const of = await thread();
    const older = await mock(of, { updatedAt: new Date('2026-01-01T00:00:00.000Z') });
    const archived = await mock(of, { status: 'ARCHIVED', updatedAt: new Date('2026-01-02T00:00:00.000Z') });
    const newer = await mock(of, { updatedAt: new Date('2026-01-03T00:00:00.000Z') });
    await mock(await thread({ projectId: world.opsProjectId }));

    expect(await list({ status: 'ACTIVE' })).toMatchObject({ ids: [newer.id, older.id], total: 2 });
    expect(await list({ status: 'ARCHIVED' })).toMatchObject({ ids: [archived.id], total: 1 });
    expect(await list({ status: 'ALL' })).toMatchObject({ ids: [newer.id, archived.id, older.id], total: 3 });
  });

  it('breaks a tie of update times by id and counts every match while paging', async () => {
    const of = await thread();
    const updatedAt = new Date('2026-01-01T00:00:00.000Z');
    for (const id of ['tie-a', 'tie-b', 'tie-c']) await mock(of, { id, updatedAt });

    expect(await list({ status: 'ACTIVE' }, 0, 2)).toMatchObject({ ids: ['tie-c', 'tie-b'], total: 3 });
    expect(await list({ status: 'ACTIVE' }, 2, 2)).toMatchObject({ ids: ['tie-a'], total: 3 });
  });

  it('filters on approval', async () => {
    const of = await thread();
    const approved = await mock(of, { approvedVersion: 1 });
    const open = await mock(of);

    expect(await list({ status: 'ALL', approved: true })).toMatchObject({ ids: [approved.id], total: 1 });
    expect(await list({ status: 'ALL', approved: false })).toMatchObject({ ids: [open.id], total: 1 });
  });

  it('keeps only mocks with a top-level comment that is neither resolved nor deleted', async () => {
    const of = await thread();
    const open = await mock(of);
    const resolved = await mock(of);
    const deleted = await mock(of);
    await mock(of);
    await comment(open.id);
    await comment(open.id);
    await comment(resolved.id, { resolvedAt: new Date() });
    const parent = await comment(deleted.id, { deletedAt: new Date() });
    await comment(deleted.id, { parentId: parent.id });

    expect(await list({ status: 'ALL', openComments: true })).toMatchObject({ ids: [open.id], total: 1 });
  });

  it('filters on ticket and on thread', async () => {
    const linked = await thread({ ticketId });
    const plain = await thread();
    const ticketed = await mock(linked);
    const other = await mock(plain);

    expect(await list({ status: 'ALL', ticketId })).toMatchObject({ ids: [ticketed.id], total: 1 });
    expect(await list({ status: 'ALL', threadId: plain.id })).toMatchObject({ ids: [other.id], total: 1 });
  });

  it('combines filters', async () => {
    const linked = await thread({ ticketId });
    const wanted = await mock(linked, { approvedVersion: 1 });
    await mock(linked);
    await mock(await thread(), { approvedVersion: 1 });
    await mock(linked, { approvedVersion: 1, status: 'ARCHIVED' });

    expect(await list({ status: 'ACTIVE', approved: true, ticketId })).toMatchObject({ ids: [wanted.id], total: 1 });
  });

  it('names the thread and the ticket, and no ticket for none or a soft-deleted one', async () => {
    const linked = await mock(await thread({ title: 'Linked', ticketId }), { updatedAt: new Date('2026-01-03T00:00:00.000Z') });
    const plain = await mock(await thread({ title: 'Plain' }), { updatedAt: new Date('2026-01-02T00:00:00.000Z') });
    const gone = await mock(await thread({ title: 'Gone', ticketId: deletedTicketId }), { updatedAt: new Date('2026-01-01T00:00:00.000Z') });

    const { rows } = await list({ status: 'ALL' });

    expect(rows.map((row) => [row.id, row.threadTitle, row.ticketRef])).toEqual([
      [linked.id, 'Linked', ticketRef],
      [plain.id, 'Plain', null],
      [gone.id, 'Gone', null],
    ]);
  });
});
