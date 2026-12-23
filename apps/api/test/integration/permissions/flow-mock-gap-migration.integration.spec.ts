import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-flow-checks: the additive columns a flow records its missing-mock notice and committed mock paths in. A flow
 * written before the migration reads as one with no notice and no paths.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/permissions/flow-mock-gap-migration.integration.spec.ts
 */
import { applyMigration, scratchSchemaBefore, type ScratchSchema } from '../../helpers/migration-schema';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20270210090000_flow_mock_gap';

integration('flow mock gap migration', () => {
  let scratch: ScratchSchema;

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, 'flow_mock_gap_mig', MIGRATION);
  }, 180_000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('adds the columns, giving rows written before it no notice and no paths', async () => {
    // One transaction, so the rows need no project or repository: the foreign keys are not what is under test.
    await scratch.db.$transaction([
      scratch.db.$executeRawUnsafe('SET LOCAL session_replication_role = replica'),
      scratch.db.$executeRawUnsafe(
        `INSERT INTO "FleetFlow" ("id", "projectId", "repoId", "entry", "createdByType", "createdById", "branch", "specSha", "setSha", "reviewerRole", "supervisorRole", "costCapUsd", "updatedAt")
         VALUES ('f1', 'p1', 'r1', 'NAX', 'USER', 'u1', 'main', 'sha', 'sha', 'reviewer', 'supervisor', 1, now())`,
      ),
      scratch.db.$executeRawUnsafe(
        `INSERT INTO "FleetFlowFeature" ("id", "flowId", "position", "feature", "specPath", "dependsOn")
         VALUES ('ff1', 'f1', 0, 'a', 'a/spec.md', ARRAY[]::TEXT[])`,
      ),
    ]);

    await applyMigration(scratch.db, MIGRATION);

    expect(await scratch.db.$queryRawUnsafe('SELECT "uiMockGap", "uiMockGapAcked" FROM "FleetFlow"'))
      .toEqual([{ uiMockGap: null, uiMockGapAcked: false }]);
    expect(await scratch.db.$queryRawUnsafe('SELECT "mockPaths" FROM "FleetFlowFeature"'))
      .toEqual([{ mockPaths: [] }]);
  });
});
