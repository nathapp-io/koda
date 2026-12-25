/**
 * secret-store job variables: the hand-written migration builds the same `SecretIssue` table as `schema.prisma`,
 * which the test schema is pushed from.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/secrets/secret-issues-migration.integration.spec.ts
 */
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { canRunDbTests } from '../../../helpers/test-environment';
import { applyMigration, scratchSchemaBefore, type ScratchSchema } from '../../../helpers/migration-schema';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270215090000_secret_issues';
const SCRATCH = 'secret_issues_mig';

interface TableShape {
  columns: unknown[];
  indexes: string[];
  constraints: string[];
}

/** The shape of `SecretIssue` in one schema, with the schema's own name removed from the definitions. */
async function tableShape(db: PrismaClient, schema: string): Promise<TableShape> {
  const unqualified = (definition: string) => definition.split(`"${schema}".`).join('').split(`${schema}.`).join('');
  const columns = await db.$queryRawUnsafe<unknown[]>(
    `SELECT column_name, data_type, udt_name, is_nullable, column_default, datetime_precision
     FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'SecretIssue'
     ORDER BY column_name`,
    schema,
  );
  const indexes = await db.$queryRawUnsafe<{ indexdef: string }[]>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'SecretIssue' ORDER BY indexname`,
    schema,
  );
  const constraints = await db.$queryRawUnsafe<{ definition: string }[]>(
    `SELECT c.conname || ' ' || pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = $1 AND t.relname = 'SecretIssue' AND c.contype IN ('p', 'f', 'u')
     ORDER BY c.conname`,
    schema,
  );
  return {
    columns,
    indexes: indexes.map((row) => unqualified(row.indexdef)),
    constraints: constraints.map((row) => unqualified(row.definition)),
  };
}

integration('secret issues migration', () => {
  let scratch: ScratchSchema;
  let pushed: PrismaClient;
  let migrated: TableShape;

  beforeAll(async () => {
    const url = process.env.DATABASE_URL as string;
    scratch = await scratchSchemaBefore(url, SCRATCH, MIGRATION);
    await applyMigration(scratch.db, MIGRATION);
    migrated = await tableShape(scratch.db, SCRATCH);
    pushed = createTestPrismaClient();
  }, 180_000);

  afterAll(async () => {
    await pushed?.$disconnect();
    await scratch?.drop();
  });

  it('matches the table schema.prisma produces', async () => {
    const schema = new URL(process.env.DATABASE_URL as string).searchParams.get('schema') ?? 'public';

    expect(migrated).toEqual(await tableShape(pushed, schema));
  });

  it('creates the dedupe index and no foreign key', () => {
    expect(migrated.columns).toHaveLength(5);
    expect(migrated.indexes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/UNIQUE INDEX "SecretIssue_jobId_secretId_version_key".*\("jobId", "secretId", version\)/),
      ]),
    );
    expect(migrated.constraints.filter((constraint) => constraint.includes('FOREIGN KEY'))).toEqual([]);
  });
});
