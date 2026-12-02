import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-images US-003 — the backfill that gives an existing installation the two image upload keys.
 *
 * The seeder never rewrites an unlocked role, so a role stored before this story keeps its list until
 * an admin edits it. The migration appends `thread.image.upload` to the `developer` role and
 * `thread.workspace.image.upload` to the `member` role — and only when the role holds neither the key
 * nor its `!`-denial, so a deliberate denial survives and a second run changes nothing.
 *
 * The scratch schema is a throwaway schema inside the test database built by replaying every committed
 * migration before this one (`prisma db push` never runs migrations), so the `Role` rows are written by
 * the case itself, exactly as `20261130100000_developer_flow_answer_key` is tested.
 *
 * Run: cd apps/api && bun run test:db:up && KODA_DB_TESTS=1 bunx vitest run test/integration/permissions/thread-image-upload-keys-migration.integration.spec.ts
 */
import {
  applyMigration,
  migrationStatements,
  scratchSchemaBefore,
  type ScratchSchema,
} from '../../helpers/migration-schema';

const integration = canRunDbTests() ? describe : describe.skip;
const MIGRATION = '20261222091000_thread_image_upload_keys';
const PROJECT_KEY = 'thread.image.upload';
const WORKSPACE_KEY = 'thread.workspace.image.upload';

integration('thread image upload permission migration', () => {
  let scratch: ScratchSchema;
  let developerBackfill: string;
  let memberBackfill: string;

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

  beforeAll(async () => {
    scratch = await scratchSchemaBefore(
      process.env.DATABASE_URL as string,
      'thread_image_upload_keys_mig',
      MIGRATION,
    );
    const updates = migrationStatements(MIGRATION).filter((statement) =>
      statement.startsWith('UPDATE "Role"'),
    );
    developerBackfill = updates.find((statement) => statement.includes("'developer'")) ?? '';
    memberBackfill = updates.find((statement) => statement.includes("'member'")) ?? '';
    if (!developerBackfill) throw new Error('The developer upload-key update is missing from the migration');
    if (!memberBackfill) throw new Error('The member upload-key update is missing from the migration');
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Role" ("id", "key", "name", "scope", "permissions", "updatedAt") VALUES
       ('developer', 'developer', 'Developer', 'PROJECT', '[]'::jsonb, now()),
       ('member', 'member', 'Member', 'GLOBAL', '[]'::jsonb, now()),
       ('viewer', 'viewer', 'Viewer', 'PROJECT', '[]'::jsonb, now())`,
    );
  }, 180_000);

  beforeEach(async () => {
    await setRole('developer', ['thread.create']);
    await setRole('member', ['thread.workspace.create']);
    await setRole('viewer', ['ticket.read']);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('AC-12: appends thread.image.upload to a developer role without it, once', async () => {
    await applyMigration(scratch.db, MIGRATION);
    expect(await permissionsOf('developer')).toEqual(['thread.create', PROJECT_KEY]);

    await applyMigration(scratch.db, MIGRATION);
    const after = (await permissionsOf('developer')) as string[];
    expect(after).toEqual(['thread.create', PROJECT_KEY]);
    expect(after.filter((permission) => permission === PROJECT_KEY)).toHaveLength(1);
  });

  it('AC-13: leaves a developer role that denies thread.image.upload unchanged', async () => {
    await setRole('developer', ['thread.create', `!${PROJECT_KEY}`]);

    await scratch.db.$executeRawUnsafe(developerBackfill);

    expect(await permissionsOf('developer')).toEqual(['thread.create', `!${PROJECT_KEY}`]);
  });

  it('AC-14: appends thread.workspace.image.upload to a member role that lacks it', async () => {
    await scratch.db.$executeRawUnsafe(memberBackfill);

    expect(await permissionsOf('member')).toEqual(['thread.workspace.create', WORKSPACE_KEY]);
  });

  it('each statement touches only its own role', async () => {
    await scratch.db.$executeRawUnsafe(developerBackfill);

    expect(await permissionsOf('member')).toEqual(['thread.workspace.create']);
    expect(await permissionsOf('viewer')).toEqual(['ticket.read']);

    await scratch.db.$executeRawUnsafe(memberBackfill);

    expect(await permissionsOf('viewer')).toEqual(['ticket.read']);
  });

  // The same scratch schema replays `20261222090000_chat_images` (it sorts before this migration), so a
  // round-trip through the generated client proves that migration builds the table `schema.prisma`
  // declares — a missing or mistyped column fails here as a Prisma error, not in production.
  it('the chat_images migration builds the table the Prisma client writes', async () => {
    const created = await scratch.db.chatImage.create({
      data: {
        id: 'img1',
        uploaderId: 'user-1',
        mime: 'image/png',
        sizeBytes: 68,
        sha256: 'a'.repeat(64),
        width: 1,
        height: 1,
        storageKey: 'thread-images/img1',
      },
    });

    expect(created).toMatchObject({
      id: 'img1',
      uploaderId: 'user-1',
      projectId: null,
      threadId: null,
      messageId: null,
      position: null,
      attachedAt: null,
      expiredAt: null,
      storageKey: 'thread-images/img1',
    });
    await scratch.db.chatImage.delete({ where: { id: 'img1' } });
  });
});
