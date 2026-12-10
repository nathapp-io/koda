import { canRunDbTests } from '../../helpers/test-environment';
/**
 * pr-commands US-011 (PUBLISH-ENH-1) — the committed `20261210000200_thread_pr_koda_link` SQL, executed.
 *
 * `prisma db push` (what the shared test schema uses) never runs migrations, so this is the only place the migration
 * file runs: over the schema every earlier migration builds, it must add `threadPrKodaLink` (not null, boolean,
 * default true), so a project written before it keeps the koda link in its thread PR bodies and one written after it
 * gets the same default without naming the column.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/projects/project-thread-pr-koda-link-migration.integration.spec.ts
 */
import {
  applyMigration,
  migrationsBefore,
  scratchSchemaBefore,
  type ScratchSchema,
} from '../../helpers/migration-schema';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const MIGRATION = '20261210000200_thread_pr_koda_link';
const SCHEMA = 'project_thread_pr_koda_link_mig';

vi.setConfig({ testTimeout: 120_000 });

interface ColumnRow {
  column_name: string;
  is_nullable: 'YES' | 'NO';
  data_type: string;
  column_default: string | null;
}

describeIntegration('thread PR koda link migration (PG, pr-commands US-011)', () => {
  let scratch: ScratchSchema;
  let before: ColumnRow[] = [];
  let after: ColumnRow[] = [];

  const readColumns = async (): Promise<ColumnRow[]> =>
    scratch.db.$queryRawUnsafe<ColumnRow[]>(
      `SELECT "column_name", "is_nullable", "data_type", "column_default"
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'Project'`,
    );
  const threadPrKodaLinkColumn = (columns: ColumnRow[]): ColumnRow | undefined =>
    columns.find((column) => column.column_name === 'threadPrKodaLink');
  const storedValue = async (id: string): Promise<boolean> => {
    const [row] = await scratch.db.$queryRawUnsafe<{ threadPrKodaLink: boolean }[]>(
      `SELECT "threadPrKodaLink" FROM "Project" WHERE "id" = $1`, id);
    return row.threadPrKodaLink;
  };

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, SCHEMA, MIGRATION);
    // The row the migration must not break: written by the schema that preceded it, with only historical columns.
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "slug", "key", "updatedAt")
       VALUES ('proj-existing', 'Existing', 'existing', 'EXS', now())`,
    );
    before = await readColumns();
    await applyMigration(scratch.db, MIGRATION);
    after = await readColumns();
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('adds threadPrKodaLink to a schema that does not have it', () => {
    // The chain must really have run, or "no column" would be true of an empty schema.
    expect(migrationsBefore(MIGRATION).length).toBeGreaterThan(0);
    expect(threadPrKodaLinkColumn(before)).toBeUndefined();
    expect(threadPrKodaLinkColumn(after)?.column_name).toBe('threadPrKodaLink');
  });

  it('adds it as a boolean that is not null and defaults to true', () => {
    expect(threadPrKodaLinkColumn(after)).toEqual({
      column_name: 'threadPrKodaLink',
      is_nullable: 'NO',
      data_type: 'boolean',
      column_default: 'true',
    });
  });

  it('a project written before the migration reads the default', async () => {
    expect(await storedValue('proj-existing')).toBe(true);
  });

  it('a project written after the migration takes the same default', async () => {
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "slug", "key", "updatedAt")
       VALUES ('proj-after', 'After', 'after', 'AFT', now())`,
    );

    expect(await storedValue('proj-after')).toBe(true);
  });
});
