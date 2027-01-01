import { canRunDbTests } from '../../helpers/test-environment';
/**
 * spec-upload-refusal US-002 — the committed `20270126090000_thread_worktree_spec_refusal` SQL, executed.
 *
 * `prisma db push` (what the shared test schema uses) never runs migrations, so this is the only place the migration
 * file is executed: over the schema every earlier migration builds, it must add `ThreadWorktree.specRefusalReason`,
 * `specRefusalBytes` and `specRefusedAt`, all nullable and with no default, and a row written after it must read every
 * one of them null.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/thread-worktree-spec-refusal-migration.integration.spec.ts
 */
import {
  applyMigration,
  migrationsBefore,
  scratchSchemaBefore,
  type ScratchSchema,
} from '../../helpers/migration-schema';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const MIGRATION = '20270126090000_thread_worktree_spec_refusal';
const SCHEMA = 'thread_worktree_spec_refusal_mig';
const REFUSAL_COLUMNS = ['specRefusalReason', 'specRefusalBytes', 'specRefusedAt'];

vi.setConfig({ testTimeout: 180_000 });

interface ColumnRow {
  column_name: string;
  is_nullable: 'YES' | 'NO';
  data_type: string;
  column_default: string | null;
}

describeIntegration('thread worktree spec refusal migration (PG, US-002)', () => {
  let scratch: ScratchSchema;
  let refusalColumns: ColumnRow[] = [];
  let worktree: { specRefusalReason: string | null; specRefusalBytes: number | null; specRefusedAt: Date | null };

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
    refusalColumns = (await readColumns('ThreadWorktree'))
      .filter((column) => REFUSAL_COLUMNS.includes(column.column_name))
      .sort((left, right) => left.column_name.localeCompare(right.column_name));

    // A row written after the migration through the client, which now knows every column.
    const user = await scratch.db.user.create({ data: { email: 'mig-refusal@koda.test', name: 'Mig', passwordHash: 'x' } });
    const project = await scratch.db.project.create({ data: { name: 'Mig refusal', slug: 'mig-refusal', key: 'MRF' } });
    const repo = await scratch.db.fleetRepo.create({ data: {
      projectId: project.id, provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', createdById: user.id,
    } });
    const thread = await scratch.db.chatThread.create({ data: {
      projectId: project.id, title: 'Mig', createdById: user.id, backend: { kind: 'native' }, skills: [],
    } });
    worktree = await scratch.db.threadWorktree.create({
      data: { threadId: thread.id, repoId: repo.id, feature: 'f', baseRef: 'main', specPath: '.nax/features/f/spec.md' },
      select: { specRefusalReason: true, specRefusalBytes: true, specRefusedAt: true },
    });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('adds the three nullable refusal columns to ThreadWorktree', () => {
    expect(migrationsBefore(MIGRATION).length).toBeGreaterThan(0);
    expect(refusalColumns).toEqual([
      { column_name: 'specRefusalBytes', is_nullable: 'YES', data_type: 'integer', column_default: null },
      { column_name: 'specRefusalReason', is_nullable: 'YES', data_type: 'text', column_default: null },
      { column_name: 'specRefusedAt', is_nullable: 'YES', data_type: 'timestamp without time zone', column_default: null },
    ]);
  });

  it('reads a new ThreadWorktree row with all three refusal columns null', () => {
    expect(worktree).toEqual({ specRefusalReason: null, specRefusalBytes: null, specRefusedAt: null });
  });
});
