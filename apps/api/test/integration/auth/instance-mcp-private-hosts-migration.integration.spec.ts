import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-mcp US-002 — the committed `20261223091000_instance_mcp_private_hosts` SQL, executed.
 *
 * `prisma db push` (what the shared test schema uses) never runs migrations, so this is the only place
 * the migration file is executed: over the schema every earlier migration builds, it must add
 * `mcpPrivateHosts` (not null, default `[]`, jsonb) to the one setting row and leave the two-factor
 * setting that was written before it untouched.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/instance-mcp-private-hosts-migration.integration.spec.ts
 */
import {
  applyMigration,
  migrationsBefore,
  scratchSchemaBefore,
  type ScratchSchema,
} from '../../helpers/migration-schema';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const MIGRATION = '20261223091000_instance_mcp_private_hosts';
const SCHEMA = 'instance_mcp_hosts_mig';
const COLUMN = 'mcpPrivateHosts';

vi.setConfig({ testTimeout: 120_000 });

interface ColumnRow {
  column_name: string;
  is_nullable: 'YES' | 'NO';
  data_type: string;
  column_default: string | null;
}

describeIntegration('instance MCP private hosts migration (PG, thread-mcp US-002)', () => {
  let scratch: ScratchSchema;
  let before: ColumnRow[] = [];
  let after: ColumnRow[] = [];

  const readColumns = async (): Promise<ColumnRow[]> =>
    scratch.db.$queryRawUnsafe<ColumnRow[]>(
      `SELECT "column_name", "is_nullable", "data_type", "column_default"
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'InstanceSecuritySetting'`,
    );

  const hostsColumn = (columns: ColumnRow[]): ColumnRow | undefined =>
    columns.find((column) => column.column_name === COLUMN);

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(process.env.DATABASE_URL as string, SCHEMA, MIGRATION);
    before = await readColumns();
    // The row the migration must not break: written by the schema that preceded it.
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "InstanceSecuritySetting" ("id", "requireTwoFactor", "updatedAt")
       VALUES ('default', true, now())`,
    );
    await applyMigration(scratch.db, MIGRATION);
    after = await readColumns();
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('adds the column to a schema that does not have it', () => {
    // The chain must really have run, or "no column" would be true of an empty schema.
    expect(migrationsBefore(MIGRATION).length).toBeGreaterThan(0);
    expect(hostsColumn(before)).toBeUndefined();
    expect(hostsColumn(after)?.column_name).toBe(COLUMN);
  });

  it('makes the column a not-null jsonb list defaulting to the empty allowlist', () => {
    expect(hostsColumn(after)).toEqual({
      column_name: COLUMN,
      is_nullable: 'NO',
      data_type: 'jsonb',
      column_default: "'[]'::jsonb",
    });
  });

  it('reads a row written before the migration as an empty allowlist with its setting kept', async () => {
    const [row] = await scratch.db.$queryRawUnsafe<{ mcpPrivateHosts: unknown; requireTwoFactor: boolean }[]>(
      `SELECT "mcpPrivateHosts", "requireTwoFactor"
         FROM "InstanceSecuritySetting" WHERE "id" = 'default'`,
    );

    expect(row).toEqual({ mcpPrivateHosts: [], requireTwoFactor: true });
  });
});
