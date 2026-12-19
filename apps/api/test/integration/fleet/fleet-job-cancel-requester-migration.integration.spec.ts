import { canRunDbTests } from '../../helpers/test-environment';
import { applyMigration, migrationsBefore, scratchSchemaBefore, ScratchSchema } from '../../helpers/migration-schema';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270125090000_job_cancel_requester';
const SCHEMA = 'fleet_job_cancel_requester_mig';
vi.setConfig({ testTimeout: 120_000 });

interface ColumnRow { column_name: string; is_nullable: 'YES' | 'NO'; data_type: string }

describeIntegration('FleetJob cancellation requester migration (PG)', () => {
  let scratch: ScratchSchema;
  let before: ColumnRow[] = [];
  let after: ColumnRow[] = [];

  const columns = async (): Promise<ColumnRow[]> => scratch.db.$queryRawUnsafe<ColumnRow[]>(
    `SELECT column_name, is_nullable, data_type FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'FleetJob'`,
  );

  const insertJob = async (id: string): Promise<void> => {
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "slug", "key", "updatedAt") VALUES ('p-${id}', 'p-${id}', 'slug-${id}', '${id}', now())`,
    );
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "FleetRepo" ("id", "projectId", "provider", "owner", "name", "defaultBranch", "createdById")
       VALUES ('r-${id}', 'p-${id}', 'github', 'acme', 'app-${id}', 'main', 'u1')`,
    );
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "FleetJob" ("id", "projectId", "repoId", "ref", "command", "feature", "profiles", "maxCostUsd",
                               "selectorLabels", "requestedById", "updatedAt")
       VALUES ('${id}', 'p-${id}', 'r-${id}', 'main', 'RUN', 'feature-${id}', '{}', 5, '{}', 'u1', now())`,
    );
  };

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, SCHEMA, MIGRATION);
    before = await columns();
    await insertJob('existing');
    await applyMigration(scratch.db, MIGRATION);
    after = await columns();
  }, 120_000);

  afterAll(async () => { await scratch?.drop(); });

  it('US-002 AC-1: applies the migration and adds nullable TEXT columns', () => {
    expect(migrationsBefore(MIGRATION).length).toBeGreaterThan(0);
    expect(before.some(({ column_name }) => column_name === 'configResult')).toBe(true);
    expect(columnsFrom(before)).toEqual([]);
    expect(columnsFrom(after)).toEqual([
      { column_name: 'cancelRequestedById', is_nullable: 'YES', data_type: 'text' },
      { column_name: 'cancelRequestedByType', is_nullable: 'YES', data_type: 'text' },
    ]);
  });

  it('US-002 AC-1: rows inserted after the migration default both fields to null', async () => {
    await insertJob('new');
    const rows = await scratch.db.$queryRawUnsafe<Array<{ cancelRequestedById: string | null; cancelRequestedByType: string | null }>>(
      `SELECT "cancelRequestedById", "cancelRequestedByType" FROM "FleetJob" WHERE "id" = 'new'`,
    );
    expect(rows).toEqual([{ cancelRequestedById: null, cancelRequestedByType: null }]);
  });
});

const FIELD_NAMES = ['cancelRequestedById', 'cancelRequestedByType'];
const columnsFrom = (rows: ColumnRow[]) => rows.filter(({ column_name }) => FIELD_NAMES.includes(column_name)).sort((a, b) => a.column_name.localeCompare(b.column_name));
