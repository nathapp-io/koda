import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mocks-core: the backfill that gives an existing installation the `mock.create` key.
 *
 * The seeder never rewrites an unlocked role, so the migration appends the key to the stored
 * `developer` role, and only when the role holds neither the key nor its `!`-denial. `mock.read`
 * needs no backfill: the project roles reach it through `*.read`.
 *
 * Run: cd apps/api && bun run test:db:up && KODA_DB_TESTS=1 bunx vitest run test/integration/permissions/mocks-core-migration.integration.spec.ts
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
const KEY = 'mock.create';

const migrationName = (): string => {
  const name = readdirSync(join(__dirname, '../../../prisma/migrations')).find((entry) =>
    entry.endsWith('_mocks_core'),
  );
  if (!name) throw new Error('The mocks_core migration is missing');
  return name;
};

integration('mocks core migration', () => {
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

  // The migration also creates tables, so it runs once; the backfill cases replay only its UPDATE.
  let backfill: string;

  beforeAll(async () => {
    const migration = migrationName();
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'mocks_core_mig', migration);
    const update = migrationStatements(migration).find(
      (statement) => statement.startsWith('UPDATE "Role"') && statement.includes("'developer'"),
    );
    if (!update) throw new Error('The developer mock.create update is missing from the migration');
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

  it('appends mock.create to developer and leaves other roles alone', async () => {
    expect(await permissionsOf('developer')).toEqual(['thread.create', KEY]);
    expect(await permissionsOf('viewer')).toEqual(['ticket.read']);
  });

  it('does not append the key twice', async () => {
    await setRole('developer', ['thread.create', KEY]);

    await scratch.db.$executeRawUnsafe(backfill);

    expect(await permissionsOf('developer')).toEqual(['thread.create', KEY]);
  });

  it('keeps a deliberate denial', async () => {
    await setRole('developer', ['thread.create', `!${KEY}`]);

    await scratch.db.$executeRawUnsafe(backfill);

    expect(await permissionsOf('developer')).toEqual(['thread.create', `!${KEY}`]);
  });
});
