/**
 * The hand-written migration builds the same `SecretCiTarget` and `FleetRepoCiCredential` tables as
 * `schema.prisma`, which the test schema is pushed from.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-sync/ci-targets-migration.integration.spec.ts
 */
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { canRunDbTests } from '../../../helpers/test-environment';
import { applyMigration, scratchSchemaBefore, type ScratchSchema } from '../../../helpers/migration-schema';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270216090000_secret_ci_targets';
const SCRATCH = 'secret_ci_targets_mig';
const TABLES = ['SecretCiTarget', 'FleetRepoCiCredential'] as const;

interface TableShape {
  columns: unknown[];
  indexes: string[];
  constraints: string[];
}

/** The shape of one table in one schema, with the schema's own name removed from the definitions. */
async function tableShape(db: PrismaClient, schema: string, table: string): Promise<TableShape> {
  const unqualified = (definition: string) => definition.split(`"${schema}".`).join('').split(`${schema}.`).join('');
  const columns = await db.$queryRawUnsafe<unknown[]>(
    `SELECT column_name, data_type, udt_name, is_nullable, column_default, datetime_precision
     FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2
     ORDER BY column_name`,
    schema,
    table,
  );
  const indexes = await db.$queryRawUnsafe<{ indexdef: string }[]>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname`,
    schema,
    table,
  );
  const constraints = await db.$queryRawUnsafe<{ definition: string }[]>(
    `SELECT c.conname || ' ' || pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = $1 AND t.relname = $2 AND c.contype IN ('p', 'f', 'u')
     ORDER BY c.conname`,
    schema,
    table,
  );
  return {
    columns,
    indexes: indexes.map((row) => unqualified(row.indexdef)),
    constraints: constraints.map((row) => unqualified(row.definition)),
  };
}

integration('CI targets migration', () => {
  let scratch: ScratchSchema;
  let pushed: PrismaClient;

  beforeAll(async () => {
    const url = process.env.DATABASE_URL as string;
    scratch = await scratchSchemaBefore(url, SCRATCH, MIGRATION);
    await applyMigration(scratch.db, MIGRATION);
    pushed = createTestPrismaClient();
  }, 180_000);

  afterAll(async () => {
    await pushed?.$disconnect();
    await scratch?.drop();
  });

  it.each(TABLES)('builds %s as schema.prisma does', async (table) => {
    const schema = new URL(process.env.DATABASE_URL as string).searchParams.get('schema') ?? 'public';
    const migrated = await tableShape(scratch.db, SCRATCH, table);

    expect(migrated.columns.length).toBeGreaterThan(0);
    expect(migrated).toEqual(await tableShape(pushed, schema, table));
  });

  it('keeps a target when its secret is deleted and drops both rows with their repo', async () => {
    const targets = await tableShape(scratch.db, SCRATCH, 'SecretCiTarget');
    const credentials = await tableShape(scratch.db, SCRATCH, 'FleetRepoCiCredential');

    expect(targets.constraints).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/FOREIGN KEY \("secretId"\).*ON UPDATE CASCADE ON DELETE SET NULL/),
        expect.stringMatching(/FOREIGN KEY \("repoId"\).*ON UPDATE CASCADE ON DELETE CASCADE/),
      ]),
    );
    expect(credentials.constraints).toEqual(
      expect.arrayContaining([expect.stringMatching(/FOREIGN KEY \("repoId"\).*ON DELETE CASCADE/)]),
    );
  });
});
