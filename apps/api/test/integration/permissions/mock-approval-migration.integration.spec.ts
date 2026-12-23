import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-approval-manage: the columns an approval is stored in, and the backfill that gives an existing
 * installation the `mock.approve` and `mock.manage` keys.
 *
 * The seeder never rewrites an unlocked role, so the migration appends the own-row form of both keys
 * to the stored `developer` role, and only when the role holds neither key in any form.
 *
 * Run: cd apps/api && bun run test:db:up && KODA_DB_TESTS=1 bunx vitest run test/integration/permissions/mock-approval-migration.integration.spec.ts
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyMigration,
  migrationStatements,
  scratchSchemaBefore,
  type ScratchSchema,
} from '../../helpers/migration-schema';

const integration = canRunDbTests() ? describe : describe.skip;
const KEYS = ['mock.approve.own', 'mock.manage.own'];

const migrationName = (): string => {
  const name = readdirSync(join(__dirname, '../../../prisma/migrations')).find((entry) =>
    entry.endsWith('_mock_approval'),
  );
  if (!name) throw new Error('The mock_approval migration is missing');
  return name;
};

integration('mock approval migration', () => {
  let scratch: ScratchSchema;

  const setRole = (key: string, permissions: string[]) =>
    scratch.db.$executeRawUnsafe(
      'UPDATE "Role" SET "permissions" = $1::jsonb WHERE "key" = $2',
      JSON.stringify(permissions),
      key,
    );
  const permissionsOf = async (key: string): Promise<unknown> => {
    const rows = await scratch.db.$queryRawUnsafe<{ permissions: unknown }[]>(
      'SELECT "permissions" FROM "Role" WHERE "key" = $1',
      key,
    );
    return rows[0]?.permissions;
  };

  // The migration also adds columns, so it runs once; the backfill cases replay only its UPDATE.
  let backfill: string;

  beforeAll(async () => {
    const migration = migrationName();
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'mock_approval_mig', migration);
    const update = migrationStatements(migration).find(
      (statement) => statement.startsWith('UPDATE "Role"') && statement.includes("'developer'"),
    );
    if (!update) throw new Error('The developer mock approval update is missing from the migration');
    backfill = update;
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Role" ("id", "key", "name", "scope", "permissions", "updatedAt") VALUES
       ('developer', 'developer', 'Developer', 'PROJECT', '["thread.create"]'::jsonb, now()),
       ('viewer', 'viewer', 'Viewer', 'PROJECT', '["ticket.read"]'::jsonb, now())`,
    );
    await applyMigration(scratch.db, migration);
  }, 180_000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('adds the four nullable approval columns to Mock', async () => {
    const columns = await scratch.db.$queryRawUnsafe<{ column_name: string; is_nullable: string }[]>(
      `SELECT "column_name"::text, "is_nullable"::text FROM information_schema.columns
       WHERE "table_schema" = current_schema() AND "table_name" = 'Mock' AND "column_name" LIKE 'approved%'
       ORDER BY "column_name"`,
    );
    expect(columns).toEqual(
      ['approvedAt', 'approvedById', 'approvedByType', 'approvedVersion'].map((column_name) => ({
        column_name,
        is_nullable: 'YES',
      })),
    );
  });

  it('appends both own-row keys to developer and leaves other roles alone', async () => {
    expect(await permissionsOf('developer')).toEqual(['thread.create', ...KEYS]);
    expect(await permissionsOf('viewer')).toEqual(['ticket.read']);
  });

  it('changes nothing when run again', async () => {
    await setRole('developer', ['thread.create', ...KEYS]);

    await scratch.db.$executeRawUnsafe(backfill);

    expect(await permissionsOf('developer')).toEqual(['thread.create', ...KEYS]);
  });

  it.each([
    'mock.approve',
    'mock.approve.own',
    '!mock.approve',
    '!mock.approve.own',
    'mock.manage',
    'mock.manage.own',
    '!mock.manage',
    '!mock.manage.own',
  ])('appends nothing to a developer role that already holds %s', async (entry) => {
    await setRole('developer', ['thread.create', entry]);

    await scratch.db.$executeRawUnsafe(backfill);

    expect(await permissionsOf('developer')).toEqual(['thread.create', entry]);
  });
});
