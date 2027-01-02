import { canRunDbTests } from '../../helpers/test-environment';
/**
 * worktree-cleanup US-002 — the committed `20270123090000_thread_worktree_cleanup` SQL, executed.
 *
 * `prisma db push` (what the shared test schema uses) never runs migrations, so this is the only place the migration
 * file is executed: over the schema every earlier migration builds, it must add `ThreadWorktree.prState`,
 * `prHeadSha`, `removedAt`, `removedReason` and `Runner.diskUsage`, all nullable and with no default, and a row written
 * after it must read every one of them null.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/thread-worktree-cleanup-migration.integration.spec.ts
 */
import {
  applyMigration,
  migrationsBefore,
  scratchSchemaBefore,
  type ScratchSchema,
} from '../../helpers/migration-schema';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const MIGRATION = '20270123090000_thread_worktree_cleanup';
const SCHEMA = 'thread_worktree_cleanup_mig';
const WORKTREE_COLUMNS = ['prHeadSha', 'prState', 'removedAt', 'removedReason'];

vi.setConfig({ testTimeout: 180_000 });

interface ColumnRow {
  column_name: string;
  is_nullable: 'YES' | 'NO';
  data_type: string;
  column_default: string | null;
}

describeIntegration('thread worktree cleanup migration (PG, US-002 AC-1)', () => {
  let scratch: ScratchSchema;
  let worktreeColumns: ColumnRow[] = [];
  let runnerColumns: ColumnRow[] = [];
  let worktree: { prState: string | null; prHeadSha: string | null; removedAt: Date | null; removedReason: string | null };
  let runner: { diskUsage: unknown };

  const readColumns = (table: string): Promise<ColumnRow[]> => scratch.db.$queryRawUnsafe<ColumnRow[]>(
    `SELECT "column_name", "is_nullable", "data_type", "column_default"
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = '${table}'`,
  );

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, SCHEMA, MIGRATION);
    await applyMigration(scratch.db, MIGRATION);
    // The generated client knows every column a later migration adds, and a `FleetRepo` create sends
    // the ones with a default, so the scratch schema must carry `missionMerge`, `ciRerun` and
    // `releaseWatch` too.
    await applyMigration(scratch.db, '20270223090000_fleet_repo_mission_merge');
    await applyMigration(scratch.db, '20270304120000_fleet_ci_runs');
    await applyMigration(scratch.db, '20270305120000_release_watch');
    // operator-leftovers US-009: the generated client knows the Runner columns a later migration adds, so the
    // scratch schema carries the leftover columns too.
    await applyMigration(scratch.db, '20270308120000_runner_leftovers');
    worktreeColumns = (await readColumns('ThreadWorktree'))
      .filter((column) => WORKTREE_COLUMNS.includes(column.column_name))
      .sort((left, right) => left.column_name.localeCompare(right.column_name));
    runnerColumns = (await readColumns('Runner')).filter((column) => column.column_name === 'diskUsage');

    // Rows written after the migration through the client, which now knows every column.
    const user = await scratch.db.user.create({ data: { email: 'mig@koda.test', name: 'Mig', passwordHash: 'x' } });
    const project = await scratch.db.project.create({ data: { name: 'Mig', slug: 'mig', key: 'MIG' } });
    const repo = await scratch.db.fleetRepo.create({ data: {
      projectId: project.id, provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', createdById: user.id,
    } });
    const thread = await scratch.db.chatThread.create({ data: {
      projectId: project.id, title: 'Mig', createdById: user.id, backend: { kind: 'native' }, skills: [],
    } });
    worktree = await scratch.db.threadWorktree.create({
      data: { threadId: thread.id, repoId: repo.id, feature: 'f', baseRef: 'main', specPath: '.nax/features/f/spec.md' },
      select: { prState: true, prHeadSha: true, removedAt: true, removedReason: true },
    });
    runner = await scratch.db.runner.create({
      data: {
        name: 'mig-runner', apiKeyHash: 'hash-mig', os: 'linux', arch: 'x64', labels: [], capabilities: {},
        daemonVersion: '0.1.0', protocolVersion: 1, bootId: 'boot-mig', lastSeenAt: new Date(), createdById: user.id,
      },
      select: { diskUsage: true },
    });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('adds the four nullable worktree columns and the nullable Runner.diskUsage jsonb', () => {
    expect(migrationsBefore(MIGRATION).length).toBeGreaterThan(0);
    expect(worktreeColumns).toEqual([
      { column_name: 'prHeadSha', is_nullable: 'YES', data_type: 'text', column_default: null },
      { column_name: 'prState', is_nullable: 'YES', data_type: 'text', column_default: null },
      { column_name: 'removedAt', is_nullable: 'YES', data_type: 'timestamp without time zone', column_default: null },
      { column_name: 'removedReason', is_nullable: 'YES', data_type: 'text', column_default: null },
    ]);
    expect(runnerColumns).toEqual([
      { column_name: 'diskUsage', is_nullable: 'YES', data_type: 'jsonb', column_default: null },
    ]);
  });

  it('reads a new ThreadWorktree row with all four columns null', () => {
    expect(worktree).toEqual({ prState: null, prHeadSha: null, removedAt: null, removedReason: null });
  });

  it('reads a new Runner row with diskUsage null', () => {
    expect(runner).toEqual({ diskUsage: null });
  });
});
