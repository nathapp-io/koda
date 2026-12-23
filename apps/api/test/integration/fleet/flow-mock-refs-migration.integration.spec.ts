/**
 * mock-flow-checks: the additive column a feature records its mock reference check in. A feature written before the
 * migration reads as one with nothing missing.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/flow-mock-refs-migration.integration.spec.ts
 */
import { applyMigration, scratchSchemaBefore, type ScratchSchema } from '../../helpers/migration-schema';
import { canRunDbTests } from '../../helpers/test-environment';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270211090000_flow_mock_refs';

integration('flow mock refs migration', () => {
  let scratch: ScratchSchema;

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'flow_mock_refs_mig', MIGRATION);
  }, 180_000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('adds the column, giving features written before it an empty list', async () => {
    // One transaction, so the row needs no flow: the foreign key is not what is under test.
    await scratch.db.$transaction([
      scratch.db.$executeRawUnsafe('SET LOCAL session_replication_role = replica'),
      scratch.db.$executeRawUnsafe(
        `INSERT INTO "FleetFlowFeature" ("id", "flowId", "position", "feature", "specPath", "dependsOn")
         VALUES ('ff1', 'f1', 0, 'a', 'a/spec.md', ARRAY[]::TEXT[])`,
      ),
    ]);

    await applyMigration(scratch.db, MIGRATION);

    expect(await scratch.db.$queryRawUnsafe('SELECT "mockRefsMissing" FROM "FleetFlowFeature"'))
      .toEqual([{ mockRefsMissing: [] }]);
  });
});
