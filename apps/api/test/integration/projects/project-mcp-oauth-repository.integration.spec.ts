import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-mcp US-002 — the OAuth session and pending tables behind their repository, on real Postgres.
 *
 * The repository is the only thing that touches `ProjectMcpOAuthSession` and `ProjectMcpOAuthPending`
 * (`.nax/rules/api-data.md`), so this file exercises it directly: no HTTP layer is involved, and every
 * test owns the server row it writes against, so no test reads another's rows.
 *
 * The two properties that cannot be shown in a unit spec are here:
 * - the cascade: deleting a `ProjectMcpServer` row takes its session and pending rows with it;
 * - the single-use state: `takePending` deletes and returns in one statement, so two callers racing for
 *   one `state` redeem it exactly once, and `lockSession` serialises a refresh or a mint per session.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/projects/project-mcp-oauth-repository.integration.spec.ts
 */
import { Test, type TestingModule } from '@nestjs/testing';
import { PrismaModule, PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { createPgAdapter } from '../../../src/prisma/pg-adapter';
import { resetDb } from '../../helpers/reset-db';
import { PrismaProjectMcpOAuthRepository } from '../../../src/projects/mcp/oauth/prisma-project-mcp-oauth.repository';
import { MCP_OAUTH_PENDING_PER_SERVER_MAX } from '../../../src/projects/mcp/oauth/mcp-oauth.constants';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const TEST_TIMEOUT_MS = 30_000;

describeIntegration('thread-mcp US-002: MCP OAuth session and pending repository (PG)', () => {
  let module: TestingModule;
  let db: PrismaClient;
  let repo: PrismaProjectMcpOAuthRepository;
  let projectId: string;

  beforeAll(async () => {
    await resetDb();
    module = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({
        client: PrismaClient,
        transaction: true,
        clientOptions: { adapter: createPgAdapter(process.env.DATABASE_URL) },
      })],
      providers: [PrismaProjectMcpOAuthRepository],
    }).compile();
    await module.init();
    db = module.get<PrismaService<PrismaClient>>(PrismaService).client;
    repo = module.get(PrismaProjectMcpOAuthRepository);
    // One project for the file: `state` is unique table-wide, so each test names its own servers and states.
    const project = await db.project.create({ data: { name: 'mcp-oauth', slug: 'mcp-oauth', key: 'MOA' } });
    projectId = project.id;
  }, 60_000);

  afterAll(async () => {
    await module?.close();
  });

  /** One project MCP server row, answered by its row id — the key every OAuth row hangs off. */
  const givenServer = async (serverId: string): Promise<string> => {
    const row = await db.projectMcpServer.create({
      data: { projectId, serverId, url: `https://${serverId}.example.com/mcp` },
      select: { id: true },
    });
    return row.id;
  };

  /** One stored pending sign-in, written straight to persistence. */
  const givenPending = async (
    serverRowId: string,
    state: string,
    { createdAt = new Date(), expiresAt = new Date(Date.now() + 600_000) }: { createdAt?: Date; expiresAt?: Date } = {},
  ): Promise<{ expiresAt: Date }> => {
    const row = await db.projectMcpOAuthPending.create({
      data: {
        state,
        serverRowId,
        projectId,
        startedById: 'user-starter',
        encryptedPending: `sealed:${state}`,
        expiresAt,
        createdAt,
      },
      select: { expiresAt: true },
    });
    return row;
  };

  const pendingStates = async (serverRowId: string): Promise<string[]> => {
    const rows = await db.projectMcpOAuthPending.findMany({
      where: { serverRowId },
      orderBy: { createdAt: 'asc' },
      select: { state: true },
    });
    return rows.map((row) => row.state);
  };

  it('AC-1: upsertSession then findSession answers the written status, fingerprint, expiry and connector', async () => {
    const serverRowId = await givenServer('ac1');
    const accessTokenExpiresAt = new Date('2026-01-02T03:04:05.000Z');
    const connectedAt = new Date('2026-01-01T00:00:00.000Z');

    await repo.upsertSession(serverRowId, {
      status: 'connected',
      encryptedEntry: 'aa:bb:entry',
      encryptedAccessToken: 'aa:bb:token',
      accessTokenFingerprint: 'a1b2c3d4e5f6',
      accessTokenExpiresAt,
      connectedById: 'user-1',
      connectedAt,
    });
    const session = await repo.findSession(serverRowId);

    expect(session).toMatchObject({
      serverRowId,
      status: 'connected',
      accessTokenFingerprint: 'a1b2c3d4e5f6',
      accessTokenExpiresAt,
      connectedById: 'user-1',
      connectedAt,
    });
    // An upsert, not an insert: a second write of the same server updates that one session.
    expect(await db.projectMcpOAuthSession.count({ where: { serverRowId } })).toBe(1);
  }, TEST_TIMEOUT_MS);

  it('AC-1: upsertSession leaves the columns the write does not name as they were', async () => {
    const serverRowId = await givenServer('ac1-partial');
    const expiresAt = new Date('2026-01-02T03:04:05.000Z');
    await repo.upsertSession(serverRowId, {
      status: 'connected',
      encryptedAccessToken: 'aa:bb:token',
      accessTokenFingerprint: 'a1b2c3d4e5f6',
      accessTokenExpiresAt: expiresAt,
    });

    await repo.upsertSession(serverRowId, { lastAttemptAt: new Date('2026-01-02T00:00:00.000Z') });

    expect(await repo.findSession(serverRowId)).toMatchObject({
      status: 'connected',
      encryptedAccessToken: 'aa:bb:token',
      accessTokenFingerprint: 'a1b2c3d4e5f6',
      accessTokenExpiresAt: expiresAt,
    });
  }, TEST_TIMEOUT_MS);

  it('AC-2: deleting a ProjectMcpServer row leaves no ProjectMcpOAuthSession row for it', async () => {
    const serverRowId = await givenServer('ac2');
    await repo.upsertSession(serverRowId, { status: 'connected' });

    await db.projectMcpServer.delete({ where: { id: serverRowId } });

    expect(await db.projectMcpOAuthSession.count({ where: { serverRowId } })).toBe(0);
    expect(await repo.findSession(serverRowId)).toBeNull();
  }, TEST_TIMEOUT_MS);

  it('AC-3: deleting a ProjectMcpServer row leaves no ProjectMcpOAuthPending row for it', async () => {
    const serverRowId = await givenServer('ac3');
    await givenPending(serverRowId, 'state-ac3');

    await db.projectMcpServer.delete({ where: { id: serverRowId } });

    expect(await db.projectMcpOAuthPending.count({ where: { serverRowId } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it('AC-4: a second takePending(state) after one that returned the stored row returns null', async () => {
    const serverRowId = await givenServer('ac4');
    const seeded = await givenPending(serverRowId, 'state-ac4');

    const first = await repo.takePending('state-ac4', 'user-starter');
    const second = await repo.takePending('state-ac4', 'user-starter');

    expect(first).toMatchObject({ state: 'state-ac4', serverRowId, projectId, startedById: 'user-starter' });
    // The row comes back from a `DELETE … RETURNING`, so the mapping must still read real timestamp columns.
    expect(first?.expiresAt).toEqual(seeded.expiresAt);
    expect(second).toBeNull();
    expect(await db.projectMcpOAuthPending.count({ where: { state: 'state-ac4' } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it('AC-5: two concurrent takePending(state) calls for one stored row yield exactly one non-null result', async () => {
    const serverRowId = await givenServer('ac5');
    await givenPending(serverRowId, 'state-ac5');

    const answers = await Promise.all([repo.takePending('state-ac5', 'user-starter'), repo.takePending('state-ac5', 'user-starter')]);

    expect(answers.filter((answer) => answer !== null)).toHaveLength(1);
    expect(answers.map((answer) => answer?.state)).toContain('state-ac5');
    expect(await db.projectMcpOAuthPending.count({ where: { state: 'state-ac5' } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it('takePending by another principal returns null and leaves the row for its starter (v0.5.7 review)', async () => {
    const serverRowId = await givenServer('foreign');
    await givenPending(serverRowId, 'state-foreign');

    expect(await repo.takePending('state-foreign', 'user-other')).toBeNull();
    expect(await repo.findPending('state-foreign')).toMatchObject({ state: 'state-foreign', startedById: 'user-starter' });
    expect(await repo.takePending('state-foreign', 'user-starter')).toMatchObject({ state: 'state-foreign' });
    expect(await repo.findPending('state-foreign')).toBeNull();
  }, TEST_TIMEOUT_MS);

  it('AC-6: createPending for a server holding an expired pending row leaves no expired row for that server', async () => {
    const serverRowId = await givenServer('ac6');
    const otherServerRowId = await givenServer('ac6-other');
    const past = new Date(Date.now() - 60_000);
    await givenPending(serverRowId, 'state-ac6-expired', { createdAt: new Date(past.getTime() - 60_000), expiresAt: past });
    await givenPending(otherServerRowId, 'state-ac6-other-expired', {
      createdAt: new Date(past.getTime() - 60_000),
      expiresAt: past,
    });

    expect(await repo.createPending({
      state: 'state-ac6-new',
      serverRowId,
      projectId,
      startedById: 'user-starter',
      encryptedPending: 'sealed:new',
      endpointChangedAt: null,
      oauthGeneration: 0,
    })).not.toBeNull();

    expect(await pendingStates(serverRowId)).toEqual(['state-ac6-new']);
    // The purge is the server's own: another server's expired row is not this call's business.
    expect(await pendingStates(otherServerRowId)).toEqual(['state-ac6-other-expired']);
  }, TEST_TIMEOUT_MS);

  it('AC-7: createPending for a server already holding 5 unexpired rows leaves 5 rows, the oldest one gone', async () => {
    const serverRowId = await givenServer('ac7');
    const now = Date.now();
    const seeded = Array.from({ length: MCP_OAUTH_PENDING_PER_SERVER_MAX }, (_, index) => `state-ac7-${index}`);
    for (const [index, state] of seeded.entries()) {
      await givenPending(serverRowId, state, {
        // Five minutes apart, all unexpired: the oldest is unambiguously `state-ac7-0`.
        createdAt: new Date(now - (MCP_OAUTH_PENDING_PER_SERVER_MAX - index) * 300_000),
        expiresAt: new Date(now + 600_000),
      });
    }

    expect(await repo.createPending({
      state: 'state-ac7-new',
      serverRowId,
      projectId,
      startedById: 'user-starter',
      encryptedPending: 'sealed:new',
      endpointChangedAt: null,
      oauthGeneration: 0,
    })).not.toBeNull();

    const states = await pendingStates(serverRowId);
    expect(states).toHaveLength(MCP_OAUTH_PENDING_PER_SERVER_MAX);
    expect(states).not.toContain('state-ac7-0');
    expect(states).toEqual([...seeded.slice(1), 'state-ac7-new']);
  }, TEST_TIMEOUT_MS);

  /**
   * Fix round 1 (F1): the cap has to hold while two Connects for one server are in flight, not only one after
   * the other. Each call purges and inserts in its own transaction, so without a per-server serialisation both
   * can read the same "there is room" snapshot and both insert — leaving the server over its cap. The purge is
   * held open here so the interleaving does not depend on luck.
   */
  it('AC-7: concurrent createPending calls for one server stop at the cap of 5 rows', async () => {
    const serverRowId = await givenServer('ac7-concurrent');
    const now = Date.now();
    const seeded = Array.from({ length: MCP_OAUTH_PENDING_PER_SERVER_MAX - 1 }, (_, index) => `state-ac7-concurrent-${index}`);
    for (const [index, state] of seeded.entries()) {
      await givenPending(serverRowId, state, {
        createdAt: new Date(now - (MCP_OAUTH_PENDING_PER_SERVER_MAX - index) * 300_000),
        expiresAt: new Date(now + 600_000),
      });
    }
    const internals = PrismaProjectMcpOAuthRepository.prototype as unknown as {
      purgePendings(serverRowId: string, now: Date): Promise<void>;
    };
    // Widened after the purge's own read: the two calls now overlap between "how many rows are left" and the
    // insert, which is exactly the window the cap has to survive.
    const originalPurge = internals.purgePendings;
    const purge = vi.spyOn(internals, 'purgePendings').mockImplementation(async function (
      this: typeof internals,
      rowId: string,
      at: Date,
    ) {
      const purged = originalPurge.call(this, rowId, at);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return purged;
    });
    const states = ['state-ac7-concurrent-a', 'state-ac7-concurrent-b', 'state-ac7-concurrent-c'];
    try {
      await Promise.all(states.map((state) => repo.createPending({
        state,
        serverRowId,
        projectId,
        startedById: 'user-starter',
        encryptedPending: `sealed:${state}`,
        endpointChangedAt: null,
        oauthGeneration: 0,
      })));
    } finally {
      purge.mockRestore();
    }

    const stored = await pendingStates(serverRowId);
    expect(stored).toHaveLength(MCP_OAUTH_PENDING_PER_SERVER_MAX);
    // The oldest seeded row went first, and every begun sign-in that fit survived: none was silently dropped.
    expect(stored).not.toContain(seeded[0]);
    for (const state of states) expect(stored).toContain(state);
  }, TEST_TIMEOUT_MS);

  it('AC-8: resetSession leaves the session sign_in_required/endpoint_changed with every secret cleared', async () => {
    const serverRowId = await givenServer('ac8');
    await repo.upsertSession(serverRowId, {
      status: 'connected',
      encryptedEntry: 'aa:bb:entry',
      encryptedAccessToken: 'aa:bb:token',
      accessTokenFingerprint: 'a1b2c3d4e5f6',
      accessTokenExpiresAt: new Date('2026-01-02T03:04:05.000Z'),
      connectedById: 'user-1',
      connectedAt: new Date('2026-01-01T00:00:00.000Z'),
      lastError: 'refresh_refused',
    });

    await repo.resetSession(serverRowId);

    const session = await repo.findSession(serverRowId);
    expect({
      status: session?.status,
      lastError: session?.lastError,
      encryptedEntry: session?.encryptedEntry,
      encryptedAccessToken: session?.encryptedAccessToken,
      accessTokenFingerprint: session?.accessTokenFingerprint,
      accessTokenExpiresAt: session?.accessTokenExpiresAt,
    }).toEqual({
      status: 'sign_in_required',
      lastError: 'endpoint_changed',
      encryptedEntry: null,
      encryptedAccessToken: null,
      accessTokenFingerprint: null,
      accessTokenExpiresAt: null,
    });
  }, TEST_TIMEOUT_MS);

  it('AC-8: resetSession for a server with no session writes nothing and does not throw', async () => {
    const serverRowId = await givenServer('ac8-absent');

    await expect(repo.resetSession(serverRowId)).resolves.toBeNull();

    expect(await db.projectMcpOAuthSession.count({ where: { serverRowId } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  /**
   * Branch review B1: the versions a begin captured are checked under the server row's lock, so a settings
   * PATCH (or a Disconnect) that committed while discovery ran cannot be papered over by the pending row being
   * inserted afterwards. Both answers below store nothing and leave the server's own rows as they were.
   */
  it('B1: createPending stores nothing when the endpoint changed since the begin', async () => {
    const serverRowId = await givenServer('b1-endpoint');
    const changedAt = new Date();
    await db.projectMcpServer.update({ where: { id: serverRowId }, data: { endpointChangedAt: changedAt } });

    const stored = await repo.createPending({
      state: 'state-b1-endpoint',
      serverRowId,
      projectId,
      startedById: 'user-starter',
      encryptedPending: 'sealed:new',
      // The begin read the server before the PATCH, so it captured the marker as it was then: null.
      endpointChangedAt: null,
      oauthGeneration: 0,
    });

    expect(stored).toBeNull();
    expect(await pendingStates(serverRowId)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('B1: createPending stores nothing when the sign-in generation advanced since the begin', async () => {
    const serverRowId = await givenServer('b1-generation');
    await db.projectMcpServer.update({ where: { id: serverRowId }, data: { oauthGeneration: { increment: 1 } } });

    const stored = await repo.createPending({
      state: 'state-b1-generation',
      serverRowId,
      projectId,
      startedById: 'user-starter',
      encryptedPending: 'sealed:new',
      endpointChangedAt: null,
      oauthGeneration: 0,
    });

    expect(stored).toBeNull();
    expect(await pendingStates(serverRowId)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('B1: createPending stores the row and the versions it was begun under when nothing changed', async () => {
    const serverRowId = await givenServer('b1-unchanged');

    const stored = await repo.createPending({
      state: 'state-b1-unchanged',
      serverRowId,
      projectId,
      startedById: 'user-starter',
      encryptedPending: 'sealed:new',
      endpointChangedAt: null,
      oauthGeneration: 0,
    });

    expect(stored).toMatchObject({ state: 'state-b1-unchanged', endpointChangedAt: null, oauthGeneration: 0 });
    expect(await pendingStates(serverRowId)).toEqual(['state-b1-unchanged']);
  }, TEST_TIMEOUT_MS);

  it("AC-9: deletePendingForServer leaves another server's pending row in place", async () => {
    const serverRowId = await givenServer('ac9');
    const otherServerRowId = await givenServer('ac9-other');
    await givenPending(serverRowId, 'state-ac9');
    await givenPending(otherServerRowId, 'state-ac9-other');

    await repo.deletePendingForServer(serverRowId);

    expect(await pendingStates(serverRowId)).toEqual([]);
    expect(await pendingStates(otherServerRowId)).toEqual(['state-ac9-other']);
  }, TEST_TIMEOUT_MS);

  it('AC-11: while one lockSession callback holds a session, a second starts only after the first resolves', async () => {
    const serverRowId = await givenServer('ac11');
    await repo.upsertSession(serverRowId, { status: 'connected', accessTokenFingerprint: 'a1b2c3d4e5f6' });
    const events: string[] = [];
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstEntered = new Promise<void>((resolve) => { markFirstEntered = resolve; });

    const first = repo.lockSession(serverRowId, async (session) => {
      events.push(`first:start:${session?.accessTokenFingerprint ?? 'null'}`);
      markFirstEntered();
      await firstHeld;
      events.push('first:end');
    });
    await firstEntered;
    const second = repo.lockSession(serverRowId, async () => {
      events.push('second:start');
    });
    try {
      // The second caller is inside its transaction but blocked on the row lock the first one holds.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(events).toEqual(['first:start:a1b2c3d4e5f6']);
    } finally {
      releaseFirst();
      await Promise.all([first, second]);
    }

    expect(events).toEqual(['first:start:a1b2c3d4e5f6', 'first:end', 'second:start']);
  }, TEST_TIMEOUT_MS);
});
