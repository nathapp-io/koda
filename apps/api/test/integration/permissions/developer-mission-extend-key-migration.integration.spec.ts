import { canRunDbTests } from '../../helpers/test-environment';
import { applyMigration, migrationStatements, scratchSchemaBefore, type ScratchSchema } from '../../helpers/migration-schema';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270226090000_developer_mission_extend_key';
const START = 'fleet.mission.start';
const EXTEND = 'fleet.mission.extend';

integration('developer mission extend key migration', () => {
  let scratch: ScratchSchema;
  let backfill: string;

  const setRole = (key: string, permissions: string[]) =>
    scratch.db.$executeRawUnsafe('UPDATE "Role" SET "permissions" = $1::jsonb WHERE "key" = $2', JSON.stringify(permissions), key);
  const permissionsOf = async (key: string): Promise<unknown> => {
    const rows = await scratch.db.$queryRawUnsafe<{ permissions: unknown }[]>('SELECT "permissions" FROM "Role" WHERE "key" = $1', key);
    return rows[0]?.permissions;
  };

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'developer_mission_extend_mig', MIGRATION);
    backfill = migrationStatements(MIGRATION).find((statement) => statement.startsWith('UPDATE "Role"')) ?? '';
    if (!backfill) throw new Error('Developer mission extend update is missing from migration');
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Role" ("id", "key", "name", "scope", "permissions", "updatedAt") VALUES
       ('developer', 'developer', 'Developer', 'PROJECT', '[]'::jsonb, now()),
       ('other', 'reviewer', 'Reviewer', 'PROJECT', '[]'::jsonb, now())`,
    );
  }, 120_000);
  beforeEach(async () => {
    await setRole('developer', [START]);
    await setRole('reviewer', [START]);
  });
  afterAll(async () => { await scratch?.drop(); });

  it('AC-14: appends the key once to a developer role that lists the mission start key', async () => {
    await applyMigration(scratch.db, MIGRATION);
    expect(await permissionsOf('developer')).toEqual([START, EXTEND]);
  });

  it('AC-14: appends the key once when the migration runs twice', async () => {
    await applyMigration(scratch.db, MIGRATION);
    await applyMigration(scratch.db, MIGRATION);
    expect(await permissionsOf('developer')).toEqual([START, EXTEND]);
  });

  it('AC-14: keeps the keys the role already holds, in order, and adds nothing to another role', async () => {
    await setRole('developer', ['*.read', 'fleet.mission.start']);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('developer')).toEqual(['*.read', START, EXTEND]);
    expect(await permissionsOf('reviewer')).toEqual([START]);
  });

  it.each([
    [EXTEND],
    [`!${EXTEND}`],
    [`!${START}`],
    ['!fleet.mission.*'],
    ['!fleet.*'],
    ['!*'],
  ])('AC-15: leaves the role alone when it lists %s beside the mission start key', async (companion) => {
    await setRole('developer', [START, companion]);
    await scratch.db.$executeRawUnsafe(backfill);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('developer')).toEqual([START, companion]);
  });

  it('gives no key to a role that does not hold the mission start key', async () => {
    await setRole('developer', ['fleet.mission.create']);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('developer')).toEqual(['fleet.mission.create']);
  });

  it('adds nothing to a role whose wildcard already holds the key', async () => {
    for (const wildcard of ['fleet.mission.*', 'fleet.*', '*']) {
      await setRole('developer', [wildcard]);
      await scratch.db.$executeRawUnsafe(backfill);
      expect(await permissionsOf('developer')).toEqual([wildcard]);
    }
  });
});
