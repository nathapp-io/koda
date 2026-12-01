import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-web-tools US-002 — the committed `20261221120000_project_web_settings` SQL, executed.
 *
 * `prisma db push` (what the shared test schema uses) never runs migrations, so this is the only
 * place the migration file is executed: over the schema every earlier migration builds, it must add
 * `webEnabled` (not null, default false), `webSearchBackend` and `webSearchBaseUrl` (nullable), and a
 * project row written before it must read web off and both search fields null afterwards.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/projects/project-web-settings-migration.integration.spec.ts
 */
import {
  applyMigration,
  migrationsBefore,
  scratchSchemaBefore,
  type ScratchSchema,
} from '../../helpers/migration-schema';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const MIGRATION = '20261221120000_project_web_settings';
const SCHEMA = 'project_web_settings_mig';
const WEB_COLUMNS = ['webEnabled', 'webSearchBackend', 'webSearchBaseUrl'];

vi.setConfig({ testTimeout: 120_000 });

interface ColumnRow {
  column_name: string;
  is_nullable: 'YES' | 'NO';
  data_type: string;
  column_default: string | null;
}

describeIntegration('project web settings migration (PG, thread-web-tools US-002)', () => {
  let scratch: ScratchSchema;
  let before: ColumnRow[] = [];
  let after: ColumnRow[] = [];

  /** The three web columns this migration adds, in name order, whatever the schema holds. */
  const webColumns = (columns: ColumnRow[]): ColumnRow[] =>
    columns
      .filter((column) => WEB_COLUMNS.includes(column.column_name))
      .sort((left, right) => left.column_name.localeCompare(right.column_name));

  const readColumns = async (): Promise<ColumnRow[]> =>
    scratch.db.$queryRawUnsafe<ColumnRow[]>(
      `SELECT "column_name", "is_nullable", "data_type", "column_default"
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'Project'`,
    );

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, SCHEMA, MIGRATION);
    before = await readColumns();
    // The row the migration must not break: written by the schema that preceded it.
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "slug", "key", "updatedAt")
       VALUES ('proj-existing', 'Existing', 'existing', 'EXS', now())`,
    );
    await applyMigration(scratch.db, MIGRATION);
    after = await readColumns();
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('adds the three web columns to a schema that has none of them', () => {
    // The chain must really have run, or "no column" would be true of an empty schema.
    expect(migrationsBefore(MIGRATION).length).toBeGreaterThan(0);
    expect(webColumns(before)).toEqual([]);
    expect(webColumns(after).map((column) => column.column_name)).toEqual(WEB_COLUMNS);
  });

  it('defaults webEnabled to false and leaves both search columns nullable', () => {
    expect(webColumns(after)).toEqual([
      { column_name: 'webEnabled', is_nullable: 'NO', data_type: 'boolean', column_default: 'false' },
      { column_name: 'webSearchBackend', is_nullable: 'YES', data_type: 'text', column_default: null },
      { column_name: 'webSearchBaseUrl', is_nullable: 'YES', data_type: 'text', column_default: null },
    ]);
  });

  it('reads a row written before the migration as web off with no search backend or base URL', async () => {
    const [row] = await scratch.db.$queryRawUnsafe<
      { webEnabled: boolean; webSearchBackend: string | null; webSearchBaseUrl: string | null }[]
    >(
      `SELECT "webEnabled", "webSearchBackend", "webSearchBaseUrl"
         FROM "Project" WHERE "id" = 'proj-existing'`,
    );

    expect(row).toEqual({ webEnabled: false, webSearchBackend: null, webSearchBaseUrl: null });
  });
});
