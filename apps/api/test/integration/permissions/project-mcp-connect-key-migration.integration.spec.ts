import { canRunDbTests } from '../../helpers/test-environment';
import { applyMigration, migrationStatements, scratchSchemaBefore, type ScratchSchema } from '../../helpers/migration-schema';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270109091000_project_mcp_connect_key';
const KEY = 'project.mcp.connect';

integration('project MCP OAuth connect permission migration', () => {
  let scratch: ScratchSchema;
  let backfill: string;

  const setRole = (permissions: string[]) => scratch.db.$executeRawUnsafe(
    'UPDATE "Role" SET "permissions" = $1::jsonb WHERE "key" = $2', JSON.stringify(permissions), 'custom',
  );
  const permissions = async (): Promise<unknown> => {
    const rows = await scratch.db.$queryRawUnsafe<{ permissions: unknown }[]>(
      'SELECT "permissions" FROM "Role" WHERE "key" = $1', 'custom',
    );
    return rows[0]?.permissions;
  };

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'project_mcp_connect_key', MIGRATION);
    backfill = migrationStatements(MIGRATION).find((statement) => statement.startsWith('UPDATE "Role"')) ?? '';
    if (!backfill) throw new Error('The MCP connect-key update is missing from the migration');
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Role" ("id", "key", "name", "scope", "permissions", "updatedAt")
       VALUES ('custom', 'custom', 'Custom', 'PROJECT', '["project.read","project.update"]'::jsonb, now())`,
    );
  }, 180_000);

  beforeEach(async () => setRole(['project.read', 'project.update']));
  afterAll(async () => { await scratch?.drop(); });

  it("AC-4: appends project.mcp.connect to a role holding project.update", async () => {
    await applyMigration(scratch.db, MIGRATION);
    expect(await permissions()).toEqual(['project.read', 'project.update', KEY]);
  });

  it('AC-5: leaves the permission list unchanged on a second migration run', async () => {
    await applyMigration(scratch.db, MIGRATION);
    const once = await permissions();
    await applyMigration(scratch.db, MIGRATION);
    expect(await permissions()).toEqual(once);
    expect((await permissions() as string[]).filter((key) => key === KEY)).toHaveLength(1);
  });

  it('AC-6: preserves an explicit denial of project.mcp.connect', async () => {
    await setRole(['project.read', 'project.update', `!${KEY}`]);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissions()).toEqual(['project.read', 'project.update', `!${KEY}`]);
  });

  it('AC-7: leaves a role without project.update unchanged', async () => {
    await setRole(['project.read']);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissions()).toEqual(['project.read']);
  });
});
