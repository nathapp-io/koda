import { canRunDbTests } from '../../helpers/test-environment';
/**
 * Fleet S5a US-002 — ChatThread, ChatMessage, FleetThreadTurn, FleetJob.threadId and the
 * active (repoId, feature) partial unique index (PG).
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-chat-threads-schema.integration.spec.ts
 */
import { Prisma } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { seedFleetBase } from '../../helpers/fleet-fixtures';
import { applyMigration, scratchSchemaBefore, ScratchSchema } from '../../helpers/migration-schema';
import { createTestPrismaClient } from '../../helpers/test-prisma';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
// The migration block replays every committed migration before the target; see the sibling
// fleet schema specs, which raise the hook timeout for the same reason.
vi.setConfig({ testTimeout: 20_000 });
const MIGRATION = '20261013090000_chat_threads';

describeIntegration('fleet chat threads schema (PG)', () => {
  const prisma = createTestPrismaClient();
  let base: Awaited<ReturnType<typeof seedFleetBase>>;

  const thread = (over: Partial<Prisma.ChatThreadUncheckedCreateInput> = {}) => prisma.chatThread.create({
    data: {
      projectId: base.projectId, repoId: base.repoId, baseRef: 'main', feature: 'auth', title: 't',
      createdById: base.adminId, backend: { kind: 'native', model: 'deepseek-v3' }, skills: [],
      specPath: '.nax/features/auth/spec.md', ...over,
    },
  });

  beforeAll(async () => {
    await resetDb();
    base = await seedFleetBase(prisma);
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('allows one ACTIVE thread per repo and feature (US-002 AC8)', async () => {
    await thread({ feature: 'dup-active' });
    await expect(thread({ feature: 'dup-active' })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('allows an ACTIVE thread next to an ARCHIVED one for the same repo and feature (US-002 AC9)', async () => {
    await thread({ feature: 'after-archive', status: 'ARCHIVED', archivedAt: new Date() });
    await expect(thread({ feature: 'after-archive' })).resolves.toMatchObject({ status: 'ACTIVE' });
  });

  it('US-016: the ChatThread row carries no per-worktree column, and its worktree carries the write-path defaults', async () => {
    const t = await thread({ feature: 'write-defaults', worktrees: { create: {
      repoId: base.repoId, feature: 'write-defaults', baseRef: 'main', specPath: '.nax/features/write-defaults/spec.md',
    } } });
    const row = await prisma.chatThread.findUniqueOrThrow({ where: { id: t.id }, include: { worktrees: true } });
    for (const column of ['writtenPaths', 'publishedSha', 'specPublished', 'lastWrite', 'prUrl', 'prNumber', 'prError', 'prRequestedById', 'prRequestedByType', 'prReviewJobId', 'prReviewError']) {
      expect(Object.hasOwn(row, column)).toBe(false);
    }
    expect(row.worktrees[0]).toMatchObject({ writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null });
  });

  it('US-016: the worktree lastWrite round-trips the published JSON shape', async () => {
    const lastWrite = { kind: 'published', jobId: 'j1', at: '2026-10-15T00:00:00.000Z', sha: 'a'.repeat(40), paths: ['docs/a.md'], ignored: [] };
    const t = await thread({ feature: 'last-write', worktrees: { create: {
      repoId: base.repoId, feature: 'last-write', baseRef: 'main', specPath: '.nax/features/last-write/spec.md',
      lastWrite, writtenPaths: ['docs/a.md'], publishedSha: 'a'.repeat(40), specPublished: true,
    } } });
    const row = await prisma.threadWorktree.findFirstOrThrow({ where: { threadId: t.id } });
    expect(row.lastWrite).toEqual(lastWrite);
  });

  it('rejects a second message with the same thread and seq (US-002 AC10)', async () => {
    const t = await thread({ feature: 'seq-dup' });
    await prisma.chatMessage.create({ data: { threadId: t.id, seq: 1, role: 'user', content: 'a', status: 'complete' } });
    await expect(prisma.chatMessage.create({ data: { threadId: t.id, seq: 1, role: 'user', content: 'b', status: 'complete' } }))
      .rejects.toMatchObject({ code: 'P2002' });
  });

  it('rejects a second message with the same thread and clientMessageId (US-002 AC11)', async () => {
    const t = await thread({ feature: 'client-dup' });
    await prisma.chatMessage.create({ data: { threadId: t.id, seq: 1, role: 'user', content: 'a', status: 'complete', clientMessageId: 'cm-1' } });
    await expect(prisma.chatMessage.create({ data: { threadId: t.id, seq: 2, role: 'user', content: 'b', status: 'complete', clientMessageId: 'cm-1' } }))
      .rejects.toMatchObject({ code: 'P2002' });
  });

  it('allows several messages with a null clientMessageId in one thread (US-002 AC12)', async () => {
    const t = await thread({ feature: 'client-null' });
    await prisma.chatMessage.create({ data: { threadId: t.id, seq: 1, role: 'user', content: 'a', status: 'complete' } });
    await expect(prisma.chatMessage.create({ data: { threadId: t.id, seq: 2, role: 'user', content: 'b', status: 'complete' } }))
      .resolves.toBeDefined();
  });

  it('AC-8: batchLeadId is nullable and round-trips null and "m1" (thread-steer US-001)', async () => {
    const t = await thread({ feature: 'batch-lead' });
    // A message created without batchLeadId: the column is nullable, so the insert omits it.
    const unjoined = await prisma.chatMessage.create({ data: { threadId: t.id, seq: 1, role: 'user', content: 'first', status: 'waiting' } });
    const joined = await prisma.chatMessage.create({
      data: { threadId: t.id, seq: 2, role: 'user', content: 'second', status: 'waiting', batchLeadId: 'm1' },
    });

    expect((await prisma.chatMessage.findUniqueOrThrow({ where: { id: unjoined.id } })).batchLeadId).toBeNull();
    expect((await prisma.chatMessage.findUniqueOrThrow({ where: { id: joined.id } })).batchLeadId).toBe('m1');
  });

  it('cascades a FleetThreadTurn when its FleetJob is deleted (US-002 AC13)', async () => {
    const t = await thread({ feature: 'turn-cascade' });
    const job = await prisma.fleetJob.create({
      data: {
        projectId: base.projectId, repoId: base.repoId, ref: 'main', command: 'THREAD', feature: 'turn-cascade', profiles: [],
        selectorLabels: [], maxCostUsd: new Prisma.Decimal(1), requestedById: base.adminId, threadId: t.id,
      },
    });
    const turn = await prisma.fleetThreadTurn.create({
      data: {
        jobId: job.id, threadId: t.id, action: 'SESSION', instructions: 'go', backend: { kind: 'native' }, skills: [], resume: false,
      },
    });
    await prisma.fleetJob.update({ where: { id: job.id }, data: { state: 'CANCELLED' } });
    await prisma.fleetJob.delete({ where: { id: job.id } });
    expect(await prisma.fleetThreadTurn.findUnique({ where: { jobId: turn.jobId } })).toBeNull();
  });

  describe('the migration itself', () => {
    let scratch: ScratchSchema;
    beforeAll(async () => {
      scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'chat_threads_mig', MIGRATION);
      // A pre-existing runner row, written by the schema that precedes the migration.
      await scratch.db.$executeRawUnsafe(
        `INSERT INTO "Runner" ("id", "name", "apiKeyHash", "os", "arch", "labels", "capabilities", "daemonVersion", "protocolVersion", "bootId", "lastSeenAt", "createdById", "updatedAt")
         VALUES ('r-pre', 'pre-thread-runner', 'hash-pre', 'linux', 'x64', ARRAY['linux'], '{}', '0.1.0', 1, 'boot-1', CURRENT_TIMESTAMP, 'u-pre', CURRENT_TIMESTAMP)`,
      );
      await applyMigration(scratch.db, MIGRATION);
    });
    afterAll(async () => {
      await scratch.drop();
    });

    it('backfills an existing runner with threadCapacity 2 (US-002 AC14)', async () => {
      const row = await scratch.db.$queryRawUnsafe<Array<{ threadCapacity: number }>>(
        `SELECT "threadCapacity" FROM "Runner" WHERE "id" = 'r-pre'`,
      );
      expect(row).toEqual([{ threadCapacity: 2 }]);
    });
  });

  // thread-steer US-001: the committed migration that adds the nullable batch lead. It replays the whole history
  // before it, so it raises the hook timeout like the sibling thread schema specs.
  describe('the thread-steer migration itself', () => {
    const STEER = '20261229090000_thread_steer';
    let scratch: ScratchSchema;
    beforeAll(async () => {
      scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'thread_steer_mig', STEER);
      // A project, a thread and a message written by the schema that precedes the migration; only columns that
      // schema has are named, because the generated client always selects batchLeadId.
      await scratch.db.$executeRawUnsafe(
        `INSERT INTO "Project" ("id", "name", "slug", "key", "autoIndexOnClose", "autoAssign", "graphifyEnabled", "createdAt", "updatedAt")
         VALUES ('p-pre-steer', 'Pre steer', 'pre-steer', 'PST', true, 'OFF', false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      );
      await scratch.db.$executeRawUnsafe(
        `INSERT INTO "ChatThread" ("id", "projectId", "baseRef", "feature", "title", "createdById", "backend", "status", "skills", "specPath")
         VALUES ('thread-pre-steer', 'p-pre-steer', 'main', 'pre-steer', 'Pre steer', 'u-pre', '{"kind":"native","model":"m1"}', 'ACTIVE', '[]', '.nax/features/pre-steer/spec.md')`,
      );
      await scratch.db.$executeRawUnsafe(
        `INSERT INTO "ChatMessage" ("id", "threadId", "seq", "role", "content", "status")
         VALUES ('msg-pre-steer', 'thread-pre-steer', 1, 'user', 'hi', 'complete')`,
      );
      await applyMigration(scratch.db, STEER);
    }, 180_000);
    afterAll(async () => {
      await scratch.drop();
    });

    it('leaves an existing message unjoined and accepts a lead on a new one', async () => {
      const preExisting = await scratch.db.$queryRawUnsafe<Array<{ batchLeadId: string | null }>>(
        `SELECT "batchLeadId" FROM "ChatMessage" WHERE "id" = 'msg-pre-steer'`,
      );
      expect(preExisting).toEqual([{ batchLeadId: null }]);

      await scratch.db.$executeRawUnsafe(
        `INSERT INTO "ChatMessage" ("id", "threadId", "seq", "role", "content", "status", "batchLeadId")
         VALUES ('msg-joined', 'thread-pre-steer', 2, 'user', 'also', 'waiting', 'msg-pre-steer')`,
      );
      const joined = await scratch.db.$queryRawUnsafe<Array<{ batchLeadId: string | null }>>(
        `SELECT "batchLeadId" FROM "ChatMessage" WHERE "id" = 'msg-joined'`,
      );
      expect(joined).toEqual([{ batchLeadId: 'msg-pre-steer' }]);
    });

    // branch fix B7: the batch join is read without a thread restriction (a rejected THREAD_INPUT errors a lead's
    // joined messages, and a turn's ASSIGN is rebuilt from them), so the migration must ship the column's own index.
    it('B7: ships an index on batchLeadId for the thread-less batch lookups', async () => {
      const indexes = await scratch.db.$queryRawUnsafe<Array<{ indexname: string; indexdef: string }>>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'ChatMessage' AND indexdef LIKE '%batchLeadId%'`,
      );
      expect(indexes.map(({ indexname }) => indexname)).toContain('ChatMessage_batchLeadId_seq_idx');
      const definition = indexes.find(({ indexname }) => indexname === 'ChatMessage_batchLeadId_seq_idx')?.indexdef ?? '';
      expect(definition).toMatch(/\("batchLeadId", seq\)/);
    });
  });
});
