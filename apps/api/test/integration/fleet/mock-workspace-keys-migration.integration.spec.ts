/**
 * mock-workspace-threads — the backfill that gives an existing installation the four `mock.workspace.*` keys. The
 * seeder never rewrites an unlocked role, so a `member` role stored before this feature would keep a list without them.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-workspace-keys-migration.integration.spec.ts
 */
import { applyMigration, scratchSchemaBefore, type ScratchSchema } from '../../helpers/migration-schema';
import { canRunDbTests } from '../../helpers/test-environment';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270213090000_mock_workspace_keys';
const KEYS = ['mock.workspace.read', 'mock.workspace.create', 'mock.workspace.comment', 'mock.workspace.manage'];

integration('workspace mock permission migration', () => {
  let scratch: ScratchSchema;

  const setRole = (key: string, permissions: string[]) =>
    scratch.db.$executeRawUnsafe('UPDATE "Role" SET "permissions" = $1::jsonb WHERE "key" = $2', JSON.stringify(permissions), key);
  const permissionsOf = async (key: string): Promise<unknown> => {
    const rows = await scratch.db.$queryRawUnsafe<{ permissions: unknown }[]>(
      'SELECT "permissions" FROM "Role" WHERE "key" = $1', key,
    );
    return rows[0]?.permissions;
  };

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'mock_workspace_keys_mig', MIGRATION);
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Role" ("id", "key", "name", "scope", "permissions", "updatedAt") VALUES
       ('member', 'member', 'Member', 'GLOBAL', '[]'::jsonb, now()),
       ('developer', 'developer', 'Developer', 'PROJECT', '[]'::jsonb, now())`,
    );
  }, 180_000);

  beforeEach(async () => {
    await setRole('member', ['thread.workspace.create']);
    await setRole('developer', ['thread.create']);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('appends the four keys to the member role once, and to no other role', async () => {
    await applyMigration(scratch.db, MIGRATION);
    await applyMigration(scratch.db, MIGRATION);

    expect(await permissionsOf('member')).toEqual(['thread.workspace.create', ...KEYS]);
    expect(await permissionsOf('developer')).toEqual(['thread.create']);
  });

  it.each(KEYS)('keeps a denial of %s, and still grants the other three', async (denied) => {
    await setRole('member', [`!${denied}`]);

    await applyMigration(scratch.db, MIGRATION);

    expect(await permissionsOf('member')).toEqual([`!${denied}`, ...KEYS.filter((key) => key !== denied)]);
  });
});
