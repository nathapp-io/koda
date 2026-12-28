import { expandEntries } from '../../../src/permissions/entry-matcher';
import { canRunDbTests } from '../../helpers/test-environment';
import { applyMigration, migrationStatements, scratchSchemaBefore, type ScratchSchema } from '../../helpers/migration-schema';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270219090000_developer_mission_keys';
const FLOW = ['fleet.flow.create', 'fleet.flow.start', 'fleet.flow.stop', 'fleet.flow.answer'];
const MISSION = ['fleet.mission.create', 'fleet.mission.start', 'fleet.mission.steer', 'fleet.mission.answer'];

integration('developer mission keys migration', () => {
  let scratch: ScratchSchema;
  let backfill: string;

  const setRole = (key: string, permissions: string[]) =>
    scratch.db.$executeRawUnsafe('UPDATE "Role" SET "permissions" = $1::jsonb WHERE "key" = $2', JSON.stringify(permissions), key);
  const permissionsOf = async (key: string): Promise<unknown> => {
    const rows = await scratch.db.$queryRawUnsafe<{ permissions: unknown }[]>('SELECT "permissions" FROM "Role" WHERE "key" = $1', key);
    return rows[0]?.permissions;
  };

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'developer_mission_keys_mig', MIGRATION);
    backfill = migrationStatements(MIGRATION).find((statement) => statement.startsWith('UPDATE "Role"')) ?? '';
    if (!backfill) throw new Error('Developer mission keys update is missing from migration');
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Role" ("id", "key", "name", "scope", "permissions", "updatedAt") VALUES
       ('developer', 'developer', 'Developer', 'PROJECT', '[]'::jsonb, now()),
       ('other', 'reviewer', 'Reviewer', 'PROJECT', '[]'::jsonb, now())`,
    );
  }, 120_000);
  beforeEach(async () => {
    await setRole('developer', FLOW);
    await setRole('reviewer', FLOW);
  });
  afterAll(async () => { await scratch?.drop(); });

  it('appends each mission key beside the flow key the developer role holds', async () => {
    await applyMigration(scratch.db, MIGRATION);
    expect(await permissionsOf('developer')).toEqual([...FLOW, ...MISSION]);
  });

  it('gives no mission key whose flow key an installation removed', async () => {
    await setRole('developer', ['fleet.flow.stop']);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('developer')).toEqual(['fleet.flow.stop', 'fleet.mission.steer']);
  });

  it('preserves an explicit denial and is idempotent', async () => {
    await setRole('developer', [...FLOW, '!fleet.mission.start']);
    await scratch.db.$executeRawUnsafe(backfill);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('developer')).toEqual([
      ...FLOW, '!fleet.mission.start', 'fleet.mission.create', 'fleet.mission.steer', 'fleet.mission.answer',
    ]);
  });

  // An exclusion applies after every inclusion (entry-matcher), so an excluded flow key is not held.
  it.each([
    ['fleet.flow.start'],
    ['fleet.flow.*'],
    ['fleet.*'],
    ['*'],
  ])('gives no mission key for a flow key excluded by !%s', async (excluded) => {
    await setRole('developer', [...FLOW, `!${excluded}`]);
    await scratch.db.$executeRawUnsafe(backfill);
    await scratch.db.$executeRawUnsafe(backfill);
    const permissions = (await permissionsOf('developer')) as string[];
    const appended = excluded === 'fleet.flow.start' ? MISSION.filter((key) => key !== 'fleet.mission.start') : [];
    expect(permissions).toEqual([...FLOW, `!${excluded}`, ...appended]);
    const held = expandEntries(permissions, 'PROJECT');
    expect(MISSION.map((key) => held.has(key))).toEqual(FLOW.map((key) => held.has(key)));
  });

  it('gives every mission key to a role that holds the flow keys through a wildcard, once', async () => {
    await setRole('developer', ['fleet.flow.*']);
    await scratch.db.$executeRawUnsafe(backfill);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('developer')).toEqual(['fleet.flow.*', ...MISSION]);
  });

  it('keeps an excluded key out of a wildcard inclusion', async () => {
    await setRole('developer', ['fleet.flow.*', '!fleet.flow.stop']);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('developer')).toEqual([
      'fleet.flow.*', '!fleet.flow.stop', 'fleet.mission.create', 'fleet.mission.start', 'fleet.mission.answer',
    ]);
  });

  it.each([['fleet.*'], ['*']])('adds nothing where %s already covers the mission keys', async (wildcard) => {
    await setRole('developer', [wildcard]);
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('developer')).toEqual([wildcard]);
    expect(MISSION.every((key) => expandEntries([wildcard], 'PROJECT').has(key))).toBe(true);
  });

  it('leaves other roles unchanged', async () => {
    await scratch.db.$executeRawUnsafe(backfill);
    expect(await permissionsOf('reviewer')).toEqual(FLOW);
  });
});
