import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { canRunDbTests } from '../../helpers/test-environment';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { applyMigration } from '../../helpers/migration-schema';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const API = join(__dirname, '../../..');
const MIGRATION = '20261202000000_notification_resolved_at';

/** Execute the named SQL on a disposable schema, then compare it to the installed Prisma schema. */
describeIntegration('notification resolvedAt migration (Prisma CLI + PG)', () => {
  let admin: PrismaClient;
  let db: PrismaClient;
  let url: string;
  const schema = `notification_resolved_${randomUUID().replaceAll('-', '')}`;

  const diff = (args: string[]) => execFileSync('node', [join(API, 'node_modules/prisma/build/index.js'), 'migrate', 'diff', ...args], {
    cwd: API, env: { ...process.env, DATABASE_URL: url }, encoding: 'utf8', timeout: 60_000,
  });

  beforeAll(async () => {
    admin = createTestPrismaClient(process.env.DATABASE_URL as string);
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const target = new URL(process.env.DATABASE_URL as string);
    target.searchParams.set('schema', schema);
    url = target.toString();
    db = createTestPrismaClient(url);
    // Build the current schema with Prisma's SQL, but without this migration's column/index.
    const sql = diff(['--from-empty', '--to-schema', 'prisma/schema.prisma', '--script']);
    for (const statement of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.$executeRawUnsafe(statement);
    await db.$executeRawUnsafe('ALTER TABLE "Notification" DROP COLUMN IF EXISTS "resolvedAt"');
    await db.$executeRawUnsafe('DROP INDEX IF EXISTS "Notification_sourceType_sourceId_idx"');
    await db.$executeRawUnsafe(`INSERT INTO "User" ("id", "email", "passwordHash", "updatedAt") VALUES ('u1', 'migration@koda.test', 'x', now())`);
    await db.$executeRawUnsafe(`INSERT INTO "Notification" ("id", "userId", "category", "kind", "title", "link", "sourceType", "sourceId") VALUES ('n1', 'u1', 'FLEET_HEALTH', 'runner_offline', 'Offline', '/', 'fleet_health_alert', 'a1')`);
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  it('adds nullable resolvedAt without changing old notifications and matches schema via migrate diff', async () => {
    expect(readFileSync(join(API, 'prisma/schema.prisma'), 'utf8')).toMatch(/model Notification \{[\s\S]*?resolvedAt\s+DateTime\?/);
    await applyMigration(db, MIGRATION);
    expect(await db.$queryRawUnsafe('SELECT "id", "readAt", "resolvedAt" FROM "Notification"'))
      .toEqual([{ id: 'n1', readAt: null, resolvedAt: null }]);
    // --exit-code makes drift a failing command (exit 2); this uses the installed CLI, not db push.
    expect(diff(['--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code'])).toContain('No difference detected');
  });
});
