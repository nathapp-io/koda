import { randomUUID } from 'node:crypto';
import { applyMigration, migrationStatements, scratchSchemaBefore, type ScratchSchema } from '../../helpers/migration-schema';
import { seedFleetBase } from '../../helpers/fleet-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';

const MIGRATION = '20261124090000_thread_modes';
const describeDb = canRunDbTests() ? describe : describe.skip;
describeDb('thread modes migration over the preceding schema', () => {
  let scratch: ScratchSchema;
  beforeAll(async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('Test database URL missing');
    scratch = await scratchSchemaBefore(url, `thread_modes_${randomUUID().replaceAll('-', '')}`, MIGRATION);
    // `seedFleetBase` writes its Project row through the generated client, which selects every Project
    // scalar, so this chain also needs the three web columns the later project_web_settings migration
    // adds, and `threadPrKodaLink`, which the even later thread_pr_koda_link migration adds. The
    // assertions below only cover what the thread_modes migration writes.
    await applyMigration(scratch.db, '20261221120000_project_web_settings');
    await applyMigration(scratch.db, '20261210000200_thread_pr_koda_link');
    // `seedFleetBase` uses the current generated Project client, so include its later Project column too.
    await applyMigration(scratch.db, '20270115090000_project_recommended_profiles');
  }, 120_000);
  afterAll(async () => { await scratch?.drop(); });
  it('AC-6: applies the full migration, defaults old threads/turns to read and backfills developer once', async () => {
    const db = scratch.db;
    const world = await seedFleetBase(db);
    await db.role.update({ where: { key: 'developer' }, data: { permissions: ['thread.create', '!ticket.delete'] } });
    await db.$executeRaw`INSERT INTO "ChatThread" ("id", "projectId", "repoId", "title", "createdById", "backend", "skills") VALUES ('old-thread', ${world.projectId}, ${world.repoId}, 'Old', ${world.adminId}, '{"kind":"native"}'::jsonb, '[]'::jsonb)`;
    // The job is written as SQL, not through the client: the generated client sends every FleetJob column the
    // current schema declares, and `agentInput`/`agentResult` only arrive with the later fleet_job_agent
    // migration. This row belongs to the preceding schema, so it names only what that schema has.
    const jobId = 'old-job';
    await db.$executeRaw`INSERT INTO "FleetJob" ("id", "projectId", "repoId", "ref", "command", "feature", "profiles", "maxCostUsd", "selectorLabels", "requestedById", "threadId", "updatedAt") VALUES (${jobId}, ${world.projectId}, ${world.repoId}, 'main', 'THREAD', 'old-thread', '{}'::text[], 5, '{}'::text[], ${world.adminId}, 'old-thread', CURRENT_TIMESTAMP)`;
    await db.$executeRaw`INSERT INTO "FleetThreadTurn" ("jobId", "threadId", "action", "instructions", "backend", "skills", "resume") VALUES (${jobId}, 'old-thread', 'SESSION', '', '{"kind":"native"}'::jsonb, '[]'::jsonb, false)`;
    await applyMigration(db, MIGRATION);
    // The generated client selects every ChatThread scalar, including `preApproval`, which only the
    // later fleet_flows migration adds. Apply it so the reads below can use the client; the assertions
    // still cover only what the thread_modes migration writes.
    await applyMigration(db, '20261125090000_fleet_flows');
    // Same reason once more: the client also selects the seven ChatThread PR columns and the two
    // FleetThreadTurn publish columns, which only the thread_publish_pr migration adds.
    await applyMigration(db, '20261225090000_thread_publish_pr');
    // And again: the client selects every ChatThread scalar, so this chain also needs the `todos`
    // column, which only the thread_todos migration adds.
    await applyMigration(db, '20261230090000_thread_todos');
    // And once more for `estimatedCostUsd`, which only the thread_cost_estimate migration adds.
    await applyMigration(db, '20261231090000_thread_cost_estimate');
    // And for the three move columns, which only the pr-commands thread_move migration adds.
    await applyMigration(db, '20261210000300_thread_move');
    // And for `ticketId`, which only the ticket-spec-step chat_thread_ticket migration adds: the client selects every
    // ChatThread scalar, so the reads below need it too.
    await applyMigration(db, '20270114090000_chat_thread_ticket');
    // And for `FleetThreadTurn.repoId`, which only the thread-grow-in-place thread_worktrees migration adds: the
    // generated client selects it on every turn read.
    await applyMigration(db, '20270120090000_thread_worktrees');
    // And for the three `FleetThreadTurn` mock columns, which only the mock-publish thread_turn_mock_set migration adds.
    await applyMigration(db, '20270207090000_thread_turn_mock_set');
    expect(await db.chatThread.findUniqueOrThrow({ where: { id: 'old-thread' } })).toMatchObject({ mode: 'read', pendingApprovals: null });
    expect(await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } })).toMatchObject({ mode: 'read' });
    const backfill = migrationStatements(MIGRATION).find((s) => s.startsWith('UPDATE "Role"'));
    if (!backfill) throw new Error('Missing developer migration backfill');
    await db.$executeRawUnsafe(backfill);
    expect((await db.role.findUniqueOrThrow({ where: { key: 'developer' } })).permissions).toEqual(['thread.create', '!ticket.delete', 'thread.mode.ask']);
  }, 60_000);
});
