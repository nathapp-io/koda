/**
 * secret-store-core: the hand-written migrations build the same `Secret` table as `schema.prisma`,
 * which the test schema is pushed from.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/secrets/secrets-migration.integration.spec.ts
 */
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { canRunDbTests } from '../../../helpers/test-environment';
import { applyMigration, scratchSchemaBefore, type ScratchSchema } from '../../../helpers/migration-schema';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270214090000_secrets';
const MASK_HOSTS_MIGRATION = '20270217090000_secret_mask_hosts';
const SCRATCH = 'secrets_mig';

interface TableShape {
  columns: unknown[];
  indexes: string[];
  constraints: string[];
}

/** The shape of `Secret` in one schema, with the schema's own name removed from the definitions. */
async function tableShape(db: PrismaClient, schema: string): Promise<TableShape> {
  const unqualified = (definition: string) => definition.split(`"${schema}".`).join('').split(`${schema}.`).join('');
  const columns = await db.$queryRawUnsafe<unknown[]>(
    `SELECT column_name, data_type, udt_name, is_nullable, column_default, datetime_precision
     FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Secret'
     ORDER BY column_name`,
    schema,
  );
  const indexes = await db.$queryRawUnsafe<{ indexdef: string }[]>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'Secret' ORDER BY indexname`,
    schema,
  );
  const constraints = await db.$queryRawUnsafe<{ definition: string }[]>(
    `SELECT c.conname || ' ' || pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = $1 AND t.relname = 'Secret' AND c.contype IN ('p', 'f', 'u')
     ORDER BY c.conname`,
    schema,
  );
  return {
    columns,
    indexes: indexes.map((row) => unqualified(row.indexdef)),
    constraints: constraints.map((row) => unqualified(row.definition)),
  };
}

integration('secrets migration', () => {
  let scratch: ScratchSchema;
  let pushed: PrismaClient;
  let migrated: TableShape;

  beforeAll(async () => {
    const url = process.env.DATABASE_URL as string;
    scratch = await scratchSchemaBefore(url, SCRATCH, MIGRATION);
    await applyMigration(scratch.db, MIGRATION);
    await applyMigration(scratch.db, MASK_HOSTS_MIGRATION);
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

  it('creates the unique index, the three lookup indexes and both cascading foreign keys', () => {
    expect(migrated.columns).toHaveLength(17);
    expect(migrated.indexes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/UNIQUE INDEX "Secret_scopeKey_name_key".*\("scopeKey", name\)/),
        expect.stringMatching(/INDEX "Secret_projectId_idx".*\("projectId"\)/),
        expect.stringMatching(/INDEX "Secret_repoId_idx".*\("repoId"\)/),
        expect.stringMatching(/INDEX "Secret_storeId_level_idx".*\("storeId", level\)/),
      ]),
    );
    expect(migrated.constraints).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Secret_projectId_fkey.*REFERENCES "Project"\(id\).*ON DELETE CASCADE/),
        expect.stringMatching(/Secret_repoId_fkey.*REFERENCES "FleetRepo"\(id\).*ON DELETE CASCADE/),
      ]),
    );
  });
});
