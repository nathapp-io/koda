import { canRunDbTests } from '../../helpers/test-environment';
import { applyMigration, migrationsBefore, scratchSchemaBefore, ScratchSchema } from '../../helpers/migration-schema';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270128090000_fleet_job_attention';
const SCHEMA = 'fleet_job_attention_mig';
const INDEX = 'FleetJob_repoId_command_feature_idx';
vi.setConfig({ testTimeout: 120_000 });

interface ColumnRow { column_name: string; is_nullable: 'YES' | 'NO'; data_type: string }

const FIELD_NAMES = ['prState', 'prRefreshedAt', 'attentionDismissedAt', 'attentionDismissedById', 'attentionDismissedByType'];
const columnsFrom = (rows: ColumnRow[]) => rows
  .filter(({ column_name }) => FIELD_NAMES.includes(column_name))
  .sort((a, b) => a.column_name.localeCompare(b.column_name));

describeIntegration('FleetJob attention migration (PG)', () => {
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

  it('US-001: applies the migration and adds the five nullable columns', () => {
    expect(migrationsBefore(MIGRATION).length).toBeGreaterThan(0);
    expect(before.some(({ column_name }) => column_name === 'resultPrUrl')).toBe(true);
    expect(columnsFrom(before)).toEqual([]);
    expect(columnsFrom(after)).toEqual([
      { column_name: 'attentionDismissedAt', is_nullable: 'YES', data_type: 'timestamp without time zone' },
      { column_name: 'attentionDismissedById', is_nullable: 'YES', data_type: 'text' },
      { column_name: 'attentionDismissedByType', is_nullable: 'YES', data_type: 'text' },
      { column_name: 'prRefreshedAt', is_nullable: 'YES', data_type: 'timestamp without time zone' },
      { column_name: 'prState', is_nullable: 'YES', data_type: 'text' },
    ]);
  });

  it('US-001: indexes the attempt key (repoId, command, feature)', async () => {
    const indexes = await scratch.db.$queryRawUnsafe<Array<{ indexdef: string }>>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = '${INDEX}'`,
    );
    expect(indexes).toHaveLength(1);
    expect(indexes[0].indexdef).toContain('CREATE INDEX');
    // Postgres prints a quoted column as-is and an unquoted one bare, so the key reads `("repoId", command, feature)`.
    expect(indexes[0].indexdef).toContain('USING btree ("repoId", command, feature)');
  });

  it('US-001: a row written before the migration reads the new columns as null, and a new one too', async () => {
    await insertJob('new');
    const select = `SELECT "prState", "prRefreshedAt", "attentionDismissedAt", "attentionDismissedById", "attentionDismissedByType"
                      FROM "FleetJob" WHERE "id" = 'existing' OR "id" = 'new' ORDER BY "id"`;
    const rows = await scratch.db.$queryRawUnsafe<Array<Record<string, string | null>>>(select);
    const empty = { prState: null, prRefreshedAt: null, attentionDismissedAt: null, attentionDismissedById: null, attentionDismissedByType: null };
    expect(rows).toEqual([empty, empty]);
  });
});
