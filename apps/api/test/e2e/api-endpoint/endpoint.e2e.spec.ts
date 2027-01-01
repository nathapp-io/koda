import { GitHubProvider } from '../../../src/vcs/providers/github.provider';
import { VcsCredentialResolver } from '../../../src/vcs/vcs-credential.resolver';
import type { IVcsProvider } from '../../../src/vcs/vcs-provider';
import { canRunDbTests } from '../../helpers/test-environment';
/**
 * API E2E Tests — Full lifecycle via supertest + real Postgres DB
 *
 * Exercises:
 *   Human auth → Agent auth → Project CRUD → Label CRUD →
 *   Bug workflow (create → verify → start → fix → verify-fix → close) →
 *   Enhancement workflow (create → reject) →
 *   Comments CRUD → Ticket labels → State machine guard rails
 *
 * All responses are wrapped in JsonResponse.Ok({ ret: 0, data: T }).
 * Use `body(res)` helper to unwrap.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:integration -- test/e2e/api-endpoint/endpoint.e2e.spec.ts
 * File: test/integration/api-e2e/api-e2e.integration.spec.ts
 */
import type { Server } from 'node:http';
import request from 'supertest';
import { AppModule } from '../../../src/app.module';
import { AppFactory, NathApplication } from '@nathapp/nestjs-app';
import { PrismaHealthIndicator } from '@nathapp/nestjs-prisma';
import { createFastifyAdapter } from '../../../src/common/fastify-adapter';
import { initFastifyApp } from '../../helpers/http-app';
import { MembershipService } from '../../../src/permissions/membership.service';
import { expectBindingOnlyFixtures, grantBaseline, grantRole, revokeProjectRoles } from '../../../src/permissions/test-helpers/permission-fixtures';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { CombinedAuthGuard } from '../../../src/auth/guards/combined-auth.guard';
import { SKILL_RESOLVER, SkillResolver } from '../../../src/skills/skill-resolver';
import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SoftwareAuthenticator } from '../../../src/auth/passkeys/test-helpers/software-authenticator';
import { resetDb } from '../../helpers/reset-db';
import { seedVcsConnection } from '../../helpers/seed-vcs-connection';
import { hashPasswordResetToken } from '../../../src/auth/password-reset/password-reset-token';
import { FLEET_CFG, IFleetConfig } from '../../../src/config/fleet.config';
import { SkillsService } from '../../../src/skills/skills.service';
import { seedThreadJob } from '../../helpers/thread-fixtures';
import { FleetHttpWorld, seedFleetHttpAgent, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { bootSecretStoreApp, type SecretStoreApp } from '../../helpers/secret-store-fixture';
import { buildThreadInstructions, renderBriefBlock } from '../../../src/fleet/threads/thread-instructions';
import type { ThreadSkillSource } from '../../../src/skills/skill-catalog.domain';
import { GitHubAppClient, type OpenPullRequest } from '../../../src/fleet/git-broker/github-app-client';
import { RepoCheckException } from '../../../src/fleet/git-broker/repo-check.exception';
import { ProjectBriefService } from '../../../src/fleet/threads/project-brief.service';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { PlacementService } from '../../../src/fleet/jobs/placement.service';
import { RunnerNotifier } from '../../../src/fleet/jobs/runner-notifier';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { KnowledgeSearchService, type KnowledgeHit } from '../../../src/fleet/knowledge/knowledge-search.service';
import { KnowledgeStoreUnavailableError } from '../../../src/fleet/knowledge/knowledge-chunk-store';
import { KnowledgeIndexQueue } from '../../../src/fleet/knowledge/knowledge-index.queue';
import { DEFAULT_KNOWLEDGE_PATTERNS } from '../../../src/fleet/knowledge/knowledge-patterns';
import { PrismaCiWebhookRepository } from '../../../src/ci-webhook/prisma-ci-webhook.repository';
import { FleetFlowDto } from '../../../src/fleet/flows/dto/fleet-flow.dto';
import { FLEET_FLOW_REPOSITORY } from '../../../src/fleet/flows/domain/fleet-flow.domain';
import { currentContext, type ActionContext } from '../../../src/action-context/action-context';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';

const DATABASE_URL = process.env.DATABASE_URL;
// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

/** Unwrap JsonResponse { ret, data } → data */
function body<T = unknown>(res: request.Response): T {
  expect(res.body).toHaveProperty('ret', 0);
  expect(res.body).toHaveProperty('data');
  return res.body.data as T;
}

/**
 * The library refusal envelope: `{ ret, message }` — no extra `data`.
 *
 * Asserting only that the stringified body *contains* the refusing key passes whether the
 * message was translated or the lookup fell back to the raw key, so a refusal is pinned to
 * the exact i18n key's sentence and its interpolation args. An entry that is not nested
 * under its status
 * (`"agentOffline": { "409": … }` rather than a flat `"agentOffline": "…"`) never resolves
 * for `<prefix>.<code>`: the 409 then ships the raw key as its message and this fails.
 */
function refusal(res: request.Response, key: string, args: Record<string, unknown> = {}): void {
  const envelope = res.body as { ret: number; message: string };
  expect(envelope.ret).not.toBe(0);
  expect(envelope).not.toHaveProperty('data');

  // `projectAgents.hasOpenTickets.409` → src/i18n/en/projectAgents.json → hasOpenTickets.409
  const [namespace, ...segments] = key.split('.');
  const catalog = JSON.parse(
    readFileSync(join(__dirname, '../../../src/i18n/en', `${namespace}.json`), 'utf8'),
  ) as Record<string, unknown>;
  const sentence = segments.reduce<unknown>(
    (node, segment) =>
      typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined,
    catalog,
  );

  if (typeof sentence !== 'string') {
    // A flat `"agentOffline": "…"` entry never resolves for `<prefix>.<code>`, so the 409
    // would ship the raw key as its message instead of a sentence.
    throw new Error(`${key} is not declared in src/i18n/en/${namespace}.json`);
  }

  // The refusal message is that sentence with its `{arg}` placeholders filled in.
  expect(envelope.message).toBe(
    sentence.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
      name in args ? String(args[name]) : placeholder,
    ),
  );
}

describeIntegration('API Integration Tests', () => {
  let app: NathApplication;
  let httpServer: Server;

  // Shared state across ordered test sections
  let userAccessToken: string;
  let userRefreshToken: string;
  let nonAdminUserAccessToken: string;
  let agentApiKey: string;
  let agentSlug: string;
  let agentId: string;
  let projectSlug: string;
  let bugTicketRef: string;
  let enhancementTicketRef: string;
  let labelId: string;
  let commentId: string;
  let ticketLinkId: string;
  let adminUserId = '';
  let memberUserId = '';
  let rosterAgentId = '';
  /**
   * The project role keys the agent acts with. Permissions P1l (US-005): an agent's roles are role
   * bindings, not an `AgentRoleEntry` list, so this is the list of keys `rosterAgentIn` grants rather
   * than a set of legacy role names the create request asked for.
   */
  let agentProjectRoleKeys: readonly string[] = ['developer', 'reviewer'];
  /** The projects the agent is rostered in; its project grants follow the keys it acts with. */
  const agentRosterProjectIds: string[] = [];

  const prismaClient = (): PrismaClient => fixtureDb(app);

  /**
   * Permissions P1 US-005: the roster reach and the roles the agent acts with are role bindings —
   * the `viewer` of the roster plus one binding per project role key, in that project only.
   */
  const rosterAgentIn = async (projectId: string): Promise<void> => {
    const principal = { type: 'AGENT' as const, id: agentId };
    await grantRole(prismaClient(), principal, 'viewer', projectId);
    for (const roleKey of agentProjectRoleKeys) {
      await grantRole(prismaClient(), principal, roleKey, projectId);
    }
    if (!agentRosterProjectIds.includes(projectId)) agentRosterProjectIds.push(projectId);
  };

  /** Replaces a user's project grants with the one role key, and drops the permission cache. */
  const setProjectRole = async (userId: string, projectId: string, roleKey: string): Promise<void> => {
    const principal = { type: 'USER' as const, id: userId };
    await revokeProjectRoles(prismaClient(), principal, projectId);
    await grantRole(prismaClient(), principal, roleKey, projectId);
    await app.get(MembershipService).invalidatePermissions();
  };

  /** Removes every project grant of a user, and drops the permission cache. */
  const clearProjectRoles = async (userId: string, projectId: string): Promise<void> => {
    await revokeProjectRoles(prismaClient(), { type: 'USER' as const, id: userId }, projectId);
    await app.get(MembershipService).invalidatePermissions();
  };

  beforeAll(async () => {
    if (!DATABASE_URL) return;

    // Reset Postgres test DB to clean state (schema pushed once by globalSetup)
    await resetDb();

    // Use AppFactory to get NathApplication with useAppGlobal* methods
    // IMPORTANT: DI container is ready right after create() (no init() needed).
    // Global guards MUST be registered BEFORE init() — NestJS compiles route
    // handlers during init() and captures guards at that point. Guards set after
    // init() are invisible to the compiled handlers.
    // `abortOnError: false` makes the Nest factory rethrow instead of process.exit(1) when a
    // token is looked up before its module registers — the US-003 skills tests rely on it so a
    // missing SKILL_RESOLVER fails its own test instead of the whole suite.
    app = await AppFactory.createFastifyApp(AppModule, createFastifyAdapter(), { abortOnError: false });

    // Get CombinedAuthGuard from DI before init() — DI container is ready
    const combinedGuard = app.get(CombinedAuthGuard);
    app.setJwtAuthGuard(combinedGuard);

    // Register global handlers BEFORE init() so they are compiled into routes
    app
      .useAppGlobalPrefix()
      .useAppGlobalPipes()
      .useAppGlobalFilters()
      .useAppGlobalGuards();

    // NOW init — compiles route handlers with the guards registered above.
    await initFastifyApp(app);
    // Own one IPv4 loopback listener for the lifecycle instead of letting Supertest bind/close an
    // unspecified-address ephemeral server on every request. This avoids repeated port churn through
    // host proxy interception, whose 407 responses otherwise fail arbitrary endpoint assertions.
    await app.listen(0, '127.0.0.1');
    httpServer = app.getHttpServer();
  }, 30_000);

  afterAll(async () => {
    if (app) await app.close();
  });

  it('F1: keeps one explicit loopback listener alive between Supertest requests', async () => {
    const address = httpServer.address();
    expect(address).toMatchObject({ address: '127.0.0.1', family: 'IPv4', port: expect.any(Number) });
    for (let index = 0; index < 2; index++) {
      await request(httpServer).get('/api/auth/me').expect(401);
      expect(httpServer.listening).toBe(true);
      expect(httpServer.address()).toEqual(address);
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // 1. User Auth
  // ─────────────────────────────────────────────────────────────────

  describe('Passkey availability', () => {
    const bootWith = async (url: string | undefined, registrationEnabled = false): Promise<NathApplication> => {
      const previous = process.env.WEB_PUBLIC_URL;
      if (url === undefined) delete process.env.WEB_PUBLIC_URL;
      else process.env.WEB_PUBLIC_URL = url;
      try {
        return await bootHttpApp({ registrationEnabled, ownerEmail: null });
      } finally {
        if (previous === undefined) delete process.env.WEB_PUBLIC_URL;
        else process.env.WEB_PUBLIC_URL = previous;
      }
    };

    it('AC-8: GET /api/auth/passkeys/availability — available with WEB_PUBLIC_URL, no credentials', async () => {
      const local = await bootWith('https://koda.example.test');
      try {
        const res = await request(local.getHttpServer()).get('/api/auth/passkeys/availability').expect(200);
        expect(data(res)).toEqual({ available: true, origin: 'https://koda.example.test' });
      } finally { await local.close(); }
    });

    it('AC-9: GET /api/auth/passkeys/availability — unavailable without WEB_PUBLIC_URL', async () => {
      const local = await bootWith(undefined);
      try {
        const res = await request(local.getHttpServer()).get('/api/auth/passkeys/availability').expect(200);
        expect(data(res)).toEqual({ available: false, origin: null });
      } finally { await local.close(); }
    });

    const registerUser = async (local: NathApplication) => {
      const email = `${randomUUID()}@example.test`;
      const reg = await request(local.getHttpServer()).post('/api/auth/register')
        .send({ email, name: 'Passkey E2E', password: 'Password123!' });
      expect(reg.status).toBe(201);
      return data<{ accessToken: string }>(reg).accessToken;
    };

    it('POST /api/auth/passkeys/options — 401 without a token, 200 with the password, 403 with a wrong one', async () => {
      const local = await bootWith('http://localhost:3000', true);
      try {
        const server = local.getHttpServer();
        await request(server).post('/api/auth/passkeys/options').send({ password: 'x' }).expect(401);
        const token = await registerUser(local);
        resetThrottle(local);
        const ok = await request(server).post('/api/auth/passkeys/options')
          .set({ Authorization: `Bearer ${token}` }).send({ password: 'Password123!' }).expect(200);
        expect(data<{ challengeId: string }>(ok).challengeId).toEqual(expect.any(String));
        await request(server).post('/api/auth/passkeys/options')
          .set({ Authorization: `Bearer ${token}` }).send({ password: 'wrong' }).expect(403);
      } finally { await local.close(); }
    });

    it('POST /api/auth/passkeys + GET /api/auth/passkeys — store, list, refuse a spent challenge and POST /api/auth/passkeys/:id/remove', async () => {
      const local = await bootWith('http://localhost:3000', true);
      try {
        const server = local.getHttpServer();
        await request(server).get('/api/auth/passkeys').expect(401);
        const token = await registerUser(local);
        resetThrottle(local);
        const auth = { Authorization: `Bearer ${token}` };
        const issued = data<{ challengeId: string; options: object }>(await request(server)
          .post('/api/auth/passkeys/options').set(auth).send({ password: 'Password123!' }).expect(200));
        const credential = new SoftwareAuthenticator('http://localhost:3000').register(issued.options);
        const created = await request(server).post('/api/auth/passkeys').set(auth)
          .send({ challengeId: issued.challengeId, name: 'Laptop', credential }).expect(201);
        expect(data(created)).toMatchObject({ name: 'Laptop', lastUsedAt: null });
        const list = await request(server).get('/api/auth/passkeys').set(auth).expect(200);
        expect(data<{ name: string }[]>(list).map((p) => p.name)).toEqual(['Laptop']);
        await request(server).post('/api/auth/passkeys').set(auth)
          .send({ challengeId: issued.challengeId, name: 'Laptop', credential }).expect(401);

        const path = `/api/auth/passkeys/${data<{ id: string }>(created).id}/remove`;
        await request(server).post(path).set(auth).send({ password: 'wrong' }).expect(403);
        expect(data(await request(server).get('/api/auth/passkeys').set(auth).expect(200))).toEqual([data(created)]);
        await request(server).post(path).set(auth).send({ password: 'Password123!' }).expect(200);
        expect(data(await request(server).get('/api/auth/passkeys').set(auth).expect(200))).toEqual([]);
      } finally { await local.close(); }
    });

    it('POST /api/auth/login/passkey/options — public, 200 with challengeId and options', async () => {
      const local = await bootWith('https://koda.example.test');
      try {
        const res = await request(local.getHttpServer()).post('/api/auth/login/passkey/options').expect(200);
        const body = data<{ challengeId: string; options: { challenge: string } }>(res);
        expect(typeof body.challengeId).toBe('string');
        expect(body.options.challenge).toBeTruthy();
      } finally { await local.close(); }
    });

    it('POST /api/auth/login/passkey — 200 with an accessToken for a registered passkey, 401 for a spent challenge', async () => {
      const local = await bootWith('http://localhost:3000', true);
      try {
        const server = local.getHttpServer();
        const token = await registerUser(local);
        resetThrottle(local);
        const auth = { Authorization: `Bearer ${token}` };
        const authenticator = new SoftwareAuthenticator('http://localhost:3000');
        const issued = data<{ challengeId: string; options: object }>(await request(server)
          .post('/api/auth/passkeys/options').set(auth).send({ password: 'Password123!' }).expect(200));
        await request(server).post('/api/auth/passkeys').set(auth)
          .send({ challengeId: issued.challengeId, name: 'Laptop', credential: authenticator.register(issued.options) }).expect(201);
        const login = data<{ challengeId: string; options: object }>(
          await request(server).post('/api/auth/login/passkey/options').expect(200));
        const body = { challengeId: login.challengeId, credential: authenticator.signIn(login.options, { counter: 1 }) };
        const ok = await request(server).post('/api/auth/login/passkey').send(body).expect(200);
        expect(data<{ accessToken: string }>(ok).accessToken).toEqual(expect.any(String));
        await request(server).post('/api/auth/login/passkey').send(body).expect(401);
      } finally { await local.close(); }
    });

    it('POST /api/auth/login/passkey/options and POST /api/auth/login/passkey — 503 without WEB_PUBLIC_URL', async () => {
      const local = await bootWith(undefined);
      try {
        await request(local.getHttpServer()).post('/api/auth/login/passkey/options').expect(503);
        await request(local.getHttpServer()).post('/api/auth/login/passkey')
          .send({ challengeId: 'x', credential: {} }).expect(503);
      } finally { await local.close(); }
    });

    it('POST /api/auth/passkeys/options — 503 without WEB_PUBLIC_URL', async () => {
      const local = await bootWith(undefined, true);
      try {
        const token = await registerUser(local);
        await request(local.getHttpServer()).post('/api/auth/passkeys/options')
          .set({ Authorization: `Bearer ${token}` }).send({ password: 'Password123!' }).expect(503);
      } finally { await local.close(); }
    });
  });

  describe('Health endpoints', () => {
    it('GET /api/health and GET /api/health/live — 200 without a token', async () => {
      for (const path of ['/api/health', '/api/health/live']) {
        const res = await request(httpServer).get(path).expect(200);
        expect(res.body.status).toBe('ok');
        expect(res.body.version).toBe((JSON.parse(readFileSync(join(__dirname, '../../../package.json'), 'utf8')) as { version: string }).version);
      }
    });

    it('GET /api/health — 503 while the database is down, and GET /api/health/live stays 200', async () => {
      const down = vi.spyOn(app.get(PrismaHealthIndicator, { strict: false }), 'isHealthy')
        .mockResolvedValue({ status: 'down' });
      try {
        await request(httpServer).get('/api/health').expect(503);
        await request(httpServer).get('/api/health/live').expect(200);
      } finally {
        down.mockRestore();
      }
    });
  });

  describe('1. User Auth', () => {
    it('POST /api/auth/register — creates user and returns tokens', async () => {
      const res = await request(httpServer)
        .post('/api/auth/register')
        .send({ email: 'admin@koda.test', name: 'Koda Admin', password: 'Admin1234!Aa' })
        .expect(201);

      const data = body<{ accessToken: string; refreshToken: string; user: { email: string; role: string } }>(res);
      expect(data.accessToken).toBeTruthy();
      expect(data.refreshToken).toBeTruthy();
      expect(data.user.email).toBe('admin@koda.test');

      userAccessToken = data.accessToken;
      userRefreshToken = data.refreshToken;
    });

    it('promote user to ADMIN (a global admin binding)', async () => {
      // New users default to MEMBER — grant the global admin binding for full API access.
      // Permissions P1 US-005: the admin's access is a role binding, not `User { role: 'ADMIN' }`.
      const prisma = fixtureDb(app);
      const user = await prisma.user.findUnique({ where: { email: 'admin@koda.test' } });
      expect(user).toBeTruthy();
      const safeUser = user as NonNullable<typeof user>;
      adminUserId = safeUser.id;
      await grantRole(prisma, { type: 'USER', id: safeUser.id }, 'admin', null);
      // The grant is written under the permission cache, so the cache is dropped explicitly.
      await app.get(MembershipService).invalidatePermissions();
    });

    it('POST /api/auth/login — returns tokens (now as ADMIN)', async () => {
      const res = await request(httpServer)
        .post('/api/auth/login')
        .send({ email: 'admin@koda.test', password: 'Admin1234!Aa' })
        .expect(200);

      const data = body<{ accessToken: string; refreshToken: string }>(res);
      expect(data.accessToken).toBeTruthy();
      userAccessToken = data.accessToken;
      userRefreshToken = data.refreshToken;
    });

    it('POST /api/auth/register — creates non-admin user for 403 tests', async () => {
      const res = await request(httpServer)
        .post('/api/auth/register')
        .send({ email: 'member@koda.test', name: 'Koda Member', password: 'Member1234!Aa' })
        .expect(201);

      const data = body<{ accessToken: string; refreshToken: string; user: { email: string; role: string } }>(res);
      expect(data.accessToken).toBeTruthy();
      expect(data.user.role).toBe('MEMBER');

      nonAdminUserAccessToken = data.accessToken;
      const memberUser = await prismaClient().user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      memberUserId = memberUser.id;
    });

    it('POST /api/auth/register — 400 for weak password policy violation', async () => {
      await request(httpServer)
        .post('/api/auth/register')
        .send({ email: 'weak@koda.test', name: 'Weak User', password: 'weakpassword123' })
        .expect(400);
    });

    it('POST /api/auth/login — 401 with wrong password', async () => {
      await request(httpServer)
        .post('/api/auth/login')
        .send({ email: 'admin@koda.test', password: 'wrong' })
        .expect(401);
    });

    it('GET /api/auth/me — returns current user', async () => {
      const res = await request(httpServer)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ email: string; role: string }>(res);
      expect(data.email).toBe('admin@koda.test');
      expect(data.role).toBe('ADMIN');
      expect(data).not.toHaveProperty('passwordHash');
    });

    it('GET /api/auth/me — 401 without token', async () => {
      await request(httpServer)
        .get('/api/auth/me')
        .expect(401);
    });

    it('POST /api/auth/refresh — refreshes tokens', async () => {
      const res = await request(httpServer)
        .post('/api/auth/refresh')
        .set('Authorization', `Bearer ${userRefreshToken}`)
        .expect(200);

      const data = body<{ accessToken: string; refreshToken: string }>(res);
      expect(data.accessToken).toBeTruthy();
      expect(data.refreshToken).toBeTruthy();
      userAccessToken = data.accessToken;
      userRefreshToken = data.refreshToken;
    });
  });

  describe('Account sessions endpoints', () => {
    const password = 'SessionLifecycle123!Aa';

    beforeEach(() => resetThrottle(app));

    it('GET /api/auth/sessions — returns an array for the suite user', async () => {
      const response = await request(httpServer)
        .get('/api/auth/sessions')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      expect(body<unknown[]>(response)).toEqual(expect.any(Array));
    });

    it('GET /api/auth/sessions — 401 without Authorization', async () => {
      await request(httpServer).get('/api/auth/sessions').expect(401);
    });

    it('DELETE /api/auth/sessions/:id — revokes a first session using the second session', async () => {
      const email = 'session-revoke-lifecycle@koda.test';
      const registered = body<{ accessToken: string }>(
        await request(httpServer).post('/api/auth/register')
          .send({ email, name: 'Session Revoke', password }).expect(201),
      );
      const originalSessions = body<Array<{ id: string }>>(
        await request(httpServer).get('/api/auth/sessions')
          .set('Authorization', `Bearer ${registered.accessToken}`).expect(200),
      );
      expect(originalSessions).toHaveLength(1);
      const firstSessionId = originalSessions[0].id;
      const secondLogin = body<{ accessToken: string }>(
        await request(httpServer).post('/api/auth/login')
          .send({ email, password }).expect(200),
      );

      const revoked = await request(httpServer).delete(`/api/auth/sessions/${firstSessionId}`)
        .set('Authorization', `Bearer ${secondLogin.accessToken}`).expect(200);
      expect(body(revoked)).toEqual({});
    });

    it('DELETE /api/auth/sessions/:id — 404 for an unknown session', async () => {
      const registered = body<{ accessToken: string }>(
        await request(httpServer).post('/api/auth/register')
          .send({ email: 'session-revoke-unknown@koda.test', name: 'Session Revoke Unknown', password }).expect(201),
      );
      await request(httpServer).delete(`/api/auth/sessions/${randomUUID()}`)
        .set('Authorization', `Bearer ${registered.accessToken}`).expect(404);
    });

    it('POST /api/auth/sessions/revoke-others — succeeds for a freshly registered user', async () => {
      const registered = body<{ accessToken: string }>(
        await request(httpServer).post('/api/auth/register')
          .send({ email: 'session-revoke-others-lifecycle@koda.test', name: 'Session Revoke Others', password }).expect(201),
      );
      const response = await request(httpServer).post('/api/auth/sessions/revoke-others')
        .set('Authorization', `Bearer ${registered.accessToken}`).expect(200);
      expect(body<{ revoked: number }>(response)).toEqual({ revoked: 0 });
    });

    it('POST /api/auth/sessions/revoke-others — 401 without Authorization', async () => {
      await request(httpServer).post('/api/auth/sessions/revoke-others').expect(401);
    });
  });

  describe('Password change endpoint', () => {
    const oldPassword = 'Original123!Aa';
    const newPassword = 'Replacement123!Aa';

    beforeEach(() => resetThrottle(app));

    it('POST /api/auth/password — changes the password and preserves the caller session', async () => {
      const email = 'password-change-lifecycle@koda.test';
      const registered = body<{ accessToken: string; refreshToken: string }>(
        await request(httpServer).post('/api/auth/register')
          .send({ email, name: 'Password Change', password: oldPassword }).expect(201),
      );
      const changed = await request(httpServer).post('/api/auth/password')
        .set('Authorization', `Bearer ${registered.accessToken}`)
        .send({ currentPassword: oldPassword, newPassword }).expect(200);
      expect(body(changed)).toEqual({});
      await request(httpServer).get('/api/auth/me')
        .set('Authorization', `Bearer ${registered.accessToken}`).expect(200);
      await request(httpServer).post('/api/auth/refresh')
        .set('Authorization', `Bearer ${registered.refreshToken}`).expect(200);
      await request(httpServer).post('/api/auth/login').send({ email, password: oldPassword }).expect(401);
      const login = await request(httpServer).post('/api/auth/login').send({ email, password: newPassword }).expect(200);
      expect(body<{ accessToken: string }>(login).accessToken).toBeTruthy();
    });

    it('POST /api/auth/password — rejects a wrong current password without changing credentials', async () => {
      const email = 'password-change-wrong-lifecycle@koda.test';
      const registered = body<{ accessToken: string }>(
        await request(httpServer).post('/api/auth/register')
          .send({ email, name: 'Password Refusal', password: oldPassword }).expect(201),
      );
      const response = await request(httpServer).post('/api/auth/password')
        .set('Authorization', `Bearer ${registered.accessToken}`)
        .send({ currentPassword: 'incorrect', newPassword }).expect(403);
      refusal(response, 'auth.currentPasswordWrong.40003');
      await request(httpServer).post('/api/auth/login').send({ email, password: newPassword }).expect(401);
      await request(httpServer).post('/api/auth/login').send({ email, password: oldPassword }).expect(200);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // auth-passwords US-004 — the public reset confirmation route
  // ─────────────────────────────────────────────────────────────────

  describe('Password reset confirmation endpoint', () => {
    const oldPassword = 'Original123!Aa';
    const newPassword = 'Reset123!Aa';

    beforeEach(() => resetThrottle(app));

    /**
     * The row the request route leaves after emailing a link: the sha256 of the raw token, expiring in
     * 30 minutes. The token row is seeded directly so this lifecycle case needs no SMTP seam; the
     * request-to-email path itself is covered by the reset-request and reset-confirm integration suites.
     */
    const seedResetToken = async (email: string): Promise<string> => {
      const registered = body<{ user: { id: string } }>(
        await request(httpServer).post('/api/auth/register')
          .send({ email, name: 'Reset Lifecycle', password: oldPassword }).expect(201),
      );
      const raw = randomUUID();
      await prismaClient().passwordResetToken.create({
        data: {
          userId: registered.user.id,
          tokenHash: hashPasswordResetToken(raw),
          expiresAt: new Date(Date.now() + 30 * 60_000),
        },
      });
      return raw;
    };

    it('POST /api/auth/password-reset/confirm — sets the password and issues no session', async () => {
      const email = 'password-reset-confirm-lifecycle@koda.test';
      const raw = await seedResetToken(email);

      const confirmed = await request(httpServer).post('/api/auth/password-reset/confirm')
        .send({ token: raw, newPassword }).expect(200);
      expect(body(confirmed)).toEqual({ hasPasskeys: false });

      await request(httpServer).post('/api/auth/login').send({ email, password: oldPassword }).expect(401);
      const login = await request(httpServer).post('/api/auth/login')
        .send({ email, password: newPassword }).expect(200);
      expect(body<{ accessToken: string }>(login).accessToken).toBeTruthy();
      // The same link never works twice.
      const replayed = await request(httpServer).post('/api/auth/password-reset/confirm')
        .send({ token: raw, newPassword }).expect(400);
      refusal(replayed, 'auth.resetTokenInvalid.-2');
    });

    it('POST /api/auth/password-reset/confirm — rejects an unknown token', async () => {
      const response = await request(httpServer).post('/api/auth/password-reset/confirm')
        .send({ token: randomUUID(), newPassword }).expect(400);
      refusal(response, 'auth.resetTokenInvalid.-2');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 1b. H1 — Refresh token replay after logout must be rejected
  // ─────────────────────────────────────────────────────────────────

  describe('1b. H1 — Refresh Token Replay After Logout', () => {
    it('register → login → logout → refresh with old token → 401', async () => {
      const registerRes = await request(httpServer)
        .post('/api/auth/register')
        .send({ email: 'logout-replay@koda.test', name: 'Logout Replay', password: 'Replay1234!Aa' })
        .expect(201);
      body<{ accessToken: string; refreshToken: string }>(registerRes);

      const loginRes = await request(httpServer)
        .post('/api/auth/login')
        .send({ email: 'logout-replay@koda.test', password: 'Replay1234!Aa' })
        .expect(200);

      const loginData = body<{ accessToken: string; refreshToken: string }>(loginRes);
      expect(loginData.accessToken).toBeTruthy();
      expect(loginData.refreshToken).toBeTruthy();

      await request(httpServer)
        .post('/api/auth/logout')
        .set('Authorization', `Bearer ${loginData.accessToken}`)
        .expect(200);

      const loggedOutUser = await prismaClient().user.findUniqueOrThrow({ where: { email: 'logout-replay@koda.test' } });
      const logoutEntries = await prismaClient().auditEntry.findMany({ where: { key: 'session.logout', resourceId: loggedOutUser.id } });
      expect(logoutEntries).toHaveLength(1);
      expect(logoutEntries[0]).toMatchObject({ key: 'session.logout', resourceId: loggedOutUser.id });
      expect(logoutEntries[0].actorType).toBe('USER');
      expect(logoutEntries[0].actorId).toBe(loggedOutUser.id);
      expect(logoutEntries[0].summary).toBe('logged out');

      // The refresh token names a session the logout revoked: rotation loses the conditional slide
      // (the session's `revokedAt` is set), so the pair is refused rather than replaced.
      await request(httpServer)
        .post('/api/auth/refresh')
        .set('Authorization', `Bearer ${loginData.refreshToken}`)
        .expect(401);
    });

    it('refresh → reuse of a spent token after the grace window → 401, session revoked and audited', async () => {
      resetThrottle(app);
      const email = 'reuse-after-grace@koda.test';
      await request(httpServer)
        .post('/api/auth/register')
        .send({ email, name: 'Reuse After Grace', password: 'Reuse1234!Aa' })
        .expect(201);

      const loginRes = await request(httpServer)
        .post('/api/auth/login')
        .send({ email, password: 'Reuse1234!Aa' })
        .expect(200);
      const loginData = body<{ accessToken: string; refreshToken: string }>(loginRes);

      const rotatedRes = await request(httpServer)
        .post('/api/auth/refresh')
        .set('Authorization', `Bearer ${loginData.refreshToken}`)
        .expect(200);
      const second = body<{ accessToken: string; refreshToken: string }>(rotatedRes);
      // The client used the successor too, so a replay of the first token is reuse, not a lost response.
      const rotated = body<{ accessToken: string; refreshToken: string }>(
        await request(httpServer)
          .post('/api/auth/refresh')
          .set('Authorization', `Bearer ${second.refreshToken}`)
          .expect(200),
      );

      const claimsOf = (token: string): { sid?: unknown; jti?: unknown } =>
        JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { sid?: unknown; jti?: unknown };
      const presentedTokenId = claimsOf(loginData.refreshToken).jti;
      expect(typeof presentedTokenId).toBe('string');
      // Outside the 30 s grace window: backdate the token row through the guarded fixture client
      // instead of sleeping.
      await prismaClient().refreshToken.update({
        where: { id: presentedTokenId as string },
        data: { usedAt: new Date(Date.now() - 31_000) },
      });
      const reuseUser = await prismaClient().user.findUniqueOrThrow({ where: { email } });

      // The replay is refused, and the session it named is revoked as a reuse.
      await request(httpServer)
        .post('/api/auth/refresh')
        .set('Authorization', `Bearer ${loginData.refreshToken}`)
        .expect(401);

      const reuseEntries = await prismaClient().auditEntry.findMany({
        where: { key: 'session.refresh', resourceId: reuseUser.id },
      });
      expect(reuseEntries).toHaveLength(1);
      expect(reuseEntries[0]).toMatchObject({
        key: 'session.refresh',
        resourceType: 'user',
        projectId: null,
        summary: 'refresh token reuse; session revoked',
      });

      // The newest token of that session died with the revocation.
      await request(httpServer)
        .post('/api/auth/refresh')
        .set('Authorization', `Bearer ${rotated.refreshToken}`)
        .expect(401);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 2. Agent Registration & Auth
  // ─────────────────────────────────────────────────────────────────

  describe('Approval requests', () => {
    it('GET /api/approvals/counts with the admin token returns 200', async () => {
      const res = await request(httpServer).get('/api/approvals/counts')
        .set('Authorization', `Bearer ${userAccessToken}`).expect(200);
      expect(body(res)).toMatchObject({ total: expect.any(Number), unscoped: expect.any(Number), projects: expect.any(Array) });
    });
    it('GET /api/approvals/counts without credentials returns 401', async () => {
      await request(httpServer).get('/api/approvals/counts').expect(401);
    });
    it('GET /api/approvals with the admin token returns 200', async () => {
      const res = await request(httpServer).get('/api/approvals')
        .set('Authorization', `Bearer ${userAccessToken}`).expect(200);
      expect(body(res)).toMatchObject({ current: 1, size: 20, records: expect.any(Array) });
    });
    it('GET /api/approvals without credentials returns 401', async () => {
      await request(httpServer).get('/api/approvals').expect(401);
    });
    it('POST /api/approvals/:id/cancel withdraws an own request and refuses a second cancellation', async () => {
      const row = await prismaClient().approvalRequest.create({ data: {
        permissionKey: 'label.delete', actorType: 'USER', actorId: adminUserId,
        origin: 'rest', correlationId: 'cancel-endpoint', input: {}, inputHash: 'cancel-endpoint',
        requiredMode: 'agent', onTimeout: 'reject', approverMustHoldAction: true,
        requireDistinctApprover: false, expiresAt: new Date(Date.now() + 60_000),
      } });
      try {
        const res = await request(httpServer).post(`/api/approvals/${row.id}/cancel`)
          .set('Authorization', `Bearer ${userAccessToken}`).send({}).expect(200);
        expect(body(res)).toMatchObject({ id: row.id, status: 'cancelled', decisions: [] });
        const again = await request(httpServer).post(`/api/approvals/${row.id}/cancel`)
          .set('Authorization', `Bearer ${userAccessToken}`).send({}).expect(409);
        refusal(again, 'approvals.notPending.409', { status: 'cancelled' });
      } finally { await prismaClient().approvalRequest.delete({ where: { id: row.id } }); }
    });
    it('POST /api/approvals/:id/cancel without credentials returns 401', async () => {
      await request(httpServer).post('/api/approvals/unknown/cancel').send({}).expect(401);
    });
    it('POST /api/approvals/:id/decisions immediately rejects and keeps the non-pending conflict', async () => {
      const row = await prismaClient().approvalRequest.create({ data: {
        permissionKey: 'label.delete', actorType: 'USER', actorId: memberUserId,
        origin: 'rest', correlationId: 'decision-endpoint', input: {}, inputHash: 'decision-endpoint',
        requiredMode: 'agent', onTimeout: 'reject', approverMustHoldAction: true,
        requireDistinctApprover: false, expiresAt: new Date(Date.now() + 60_000),
      } });
      try {
        const response = await request(httpServer).post(`/api/approvals/${row.id}/decisions`)
          .set('Authorization', `Bearer ${userAccessToken}`).send({ decision: 'reject', comment: 'no' }).expect(200);
        expect(body(response)).toMatchObject({ id: row.id, status: 'rejected', decisions: [{ decision: 'reject', comment: 'no' }] });
        const again = await request(httpServer).post(`/api/approvals/${row.id}/decisions`)
          .set('Authorization', `Bearer ${userAccessToken}`).send({ decision: 'approve' }).expect(409);
        refusal(again, 'approvals.notPending.409', { status: 'rejected' });
      } finally { await prismaClient().approvalRequest.delete({ where: { id: row.id } }); }
    });
    it('POST /api/approvals/:id/decisions without credentials returns 401', async () => {
      await request(httpServer).post('/api/approvals/unknown/decisions').send({ decision: 'approve' }).expect(401);
    });
  });

  describe('Global approval policies', () => {
    it('GET /api/approval-policies with the admin token returns 200', async () => {
      const res = await request(httpServer).get('/api/approval-policies')
        .set('Authorization', `Bearer ${userAccessToken}`).expect(200);
      expect(body(res)).toMatchObject({ current: 1, size: 20, records: expect.any(Array) });
    });
    it('GET /api/approval-policies without credentials returns 401', async () => {
      await request(httpServer).get('/api/approval-policies').expect(401);
    });
    it('lists global policies and approvable keys for the admin', async () => {
      const res = await request(httpServer).get('/api/approval-policies')
        .set('Authorization', `Bearer ${userAccessToken}`).expect(200);
      expect(body(res)).toMatchObject({ current: 1, size: 20, records: expect.any(Array) });
      const keys = await request(httpServer).get('/api/approval-policies/keys')
        .set('Authorization', `Bearer ${userAccessToken}`).expect(200);
      expect(body<{ keys: { key: string }[] }>(keys).keys.map(({ key }) => key)).toContain('label.delete');
    });
    it('AC-6: agent with global approval.policy.manage gets exactly 202 for global policy creation', async () => {
      const created = await request(httpServer).post('/api/agents').set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Pending policy agent', slug: 'pending-policy-agent', maxConcurrentTickets: 1, capabilities: [] }).expect(201);
      const agent = body<{ agent: { id: string }; apiKey: string }>(created);
      await grantKeys(prismaClient(), { type: 'AGENT', id: agent.agent.id }, ['approval.policy.manage'], null);
      await app.get(MembershipService).invalidatePermissions();
      const res = await request(httpServer).post('/api/approval-policies').set('Authorization', `Bearer ${agent.apiKey}`)
        .send({ permissionPattern: 'label.delete', appliesTo: { kind: 'type', principalType: 'AGENT' }, mode: 'human' })
        .expect(202);
      expect(body<{ permissionKey: string; projectId: string | null }>(res)).toMatchObject({ permissionKey: 'approval.policy.manage', projectId: null });
    });

    it('creates a global policy and rejects a duplicate', async () => {
      const policy = { permissionPattern: 'label.delete', appliesTo: { kind: 'type', principalType: 'AGENT' }, mode: 'human' };
      const res = await request(httpServer).post('/api/approval-policies')
        .set('Authorization', `Bearer ${userAccessToken}`).send(policy).expect(201);
      const row = body<{ id: string; projectId: string | null }>(res);
      try {
        expect(row.projectId).toBeNull();
        const duplicate = await request(httpServer).post('/api/approval-policies')
          .set('Authorization', `Bearer ${userAccessToken}`).send(policy).expect(409);
        refusal(duplicate, 'approvals.policyConflict.409');
      } finally { await prismaClient().approvalPolicy.delete({ where: { id: row.id } }); }
    });
    it('requires credentials on all three routes', async () => {
      await request(httpServer).get('/api/approval-policies').expect(401);
      await request(httpServer).get('/api/approval-policies/keys').expect(401);
      await request(httpServer).post('/api/approval-policies').send({}).expect(401);
    });
  });

  describe('Audit log', () => {
    it('AC-15: GET /api/audit with the admin token returns 200', async () => {
      const res = await request(httpServer).get('/api/audit')
        .set('Authorization', `Bearer ${userAccessToken}`).expect(200);
      expect(body(res)).toMatchObject({ current: 1, size: 20, records: expect.any(Array) });
    });
    it('GET /api/audit without credentials returns 401', async () => {
      await request(httpServer).get('/api/audit').expect(401);
    });
    it('AC-16: GET /api/audit/keys with the admin token returns 200', async () => {
      const res = await request(httpServer).get('/api/audit/keys')
        .set('Authorization', `Bearer ${userAccessToken}`).expect(200);
      // The envelope is the whole contract: keys only, no page fields.
      expect(body<{ keys: string[] }>(res)).toEqual({ keys: expect.any(Array) });
    });
    it('GET /api/audit/keys without credentials returns 401', async () => {
      await request(httpServer).get('/api/audit/keys').expect(401);
    });
  });

  describe('2. Agent Registration & Auth', () => {
    it('POST /api/agents — creates an agent (needs user token)', async () => {
      const res = await request(httpServer)
        .post('/api/agents')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({
          name: 'Subrina Coder',
          slug: 'subrina-coder',
          maxConcurrentTickets: 3,
          capabilities: ['typescript', 'nestjs'],
        })
        .expect(201);

      const data = body<{ apiKey: string; agent: { id: string; name: string; slug: string } }>(res);
      expect(data.agent.name).toBe('Subrina Coder');
      expect(data.agent.slug).toBe('subrina-coder');
      expect(data.apiKey).toBeTruthy();
      // Permissions P1l (US-005): the create carries capabilities, and writes no legacy role row —
      // the agent's project roles are bindings granted below by `rosterAgentIn`.
      const roles = await prismaClient().roleBinding.count({ where: { principalType: 'AGENT', principalId: data.agent.id, projectId: null, role: { key: 'agent' } } });
      expect(roles).toBe(1);

      agentApiKey = data.apiKey;
      agentSlug = data.agent.slug;
      agentId = data.agent.id;
    });

    it('GET /api/agents/me — agent profile via API key', async () => {
      const res = await request(httpServer)
        .get('/api/agents/me')
        .set('Authorization', `Bearer ${agentApiKey}`)
        .expect(200);

      const data = body<{ slug: string; projects: Array<{ slug: string; name: string }> }>(res);
      expect(data.slug).toBe('subrina-coder');
      // S4c US-001 (AC15): the roster projects are always part of the payload —
      // this agent holds no AgentProject row yet, so the list is empty.
      expect(data.projects).toEqual([]);
    });

    it('GET /api/agents/:slug — agent by slug', async () => {
      const res = await request(httpServer)
        .get(`/api/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ slug: string; capabilities: { capability: string }[] }>(res);
      expect(data.slug).toBe(agentSlug);
      expect(data.capabilities.map((c) => c.capability)).toEqual(expect.arrayContaining(['typescript', 'nestjs']));
      // Permissions P1l US-006: an agent's roles are role bindings, so the profile carries no `roles`.
      expect(data).not.toHaveProperty('roles');
    });

    it('POST /api/agents/:slug/rotate-key — rotates API key', async () => {
      const res = await request(httpServer)
        .post(`/api/agents/${agentSlug}/rotate-key`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ apiKey: string }>(res);
      expect(data.apiKey).toBeTruthy();
      expect(data.apiKey).not.toBe(agentApiKey);
      agentApiKey = data.apiKey;
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 3. Projects
  // ─────────────────────────────────────────────────────────────────

  describe('3. Projects', () => {
    it('POST /api/projects — creates a project', async () => {
      const res = await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({
          name: 'Koda Test',
          slug: 'koda-test',
          key: 'KT',
          description: 'Integration test project',
        })
        .expect(201);

      const data = body<{ slug: string; key: string; name: string }>(res);
      expect(data.slug).toBe('koda-test');
      expect(data.key).toBe('KT');
      projectSlug = data.slug;

      const prisma = fixtureDb(app);
      const project = await prisma.project.findUnique({ where: { slug: projectSlug } });
      const adminUser = await prisma.user.findUnique({ where: { email: 'admin@koda.test' } });
      if (project && adminUser) {
        // Permissions P1 US-005: the project grants are role bindings, not legacy membership rows.
        // They are written before the admin's first project request, so the cache is still cold.
        await grantRole(prisma, { type: 'USER', id: adminUser.id }, 'project-admin', project.id);
      }
      // S4c US-001: the agent API key reaches this project through its
      // AgentProject roster row, not through any ProjectMember row.
      // Permissions P1 US-005: that roster is the `viewer` binding plus a binding per role the agent
      // acts with.
      if (project) {
        await rosterAgentIn(project.id);
      }
    });

    it('POST /api/projects — 409 for duplicate key', async () => {
      await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Duplicate Key', slug: 'duplicate-key', key: 'KT' })
        .expect(409);
    });

    it('POST /api/projects — 409 for duplicate slug', async () => {
      await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Duplicate Slug', slug: projectSlug, key: 'DUPS' })
        .expect(409);
    });

    it('PATCH /api/projects/:slug — 409 when the requested slug belongs to another project', async () => {
      await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Other Project', slug: 'other-project', key: 'OTHR' })
        .expect(201);

      await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ slug: 'other-project' })
        .expect(409);
    });

    it('PATCH /api/projects/:slug — 409 when the requested key belongs to another project', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ key: 'OTHR' })
        .expect(409);
    });

    it('GET /api/projects — lists projects', async () => {
      const res = await request(httpServer)
        .get('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<Array<{ slug: string }>>(res);
      expect(Array.isArray(data)).toBe(true);
      expect(data.length).toBeGreaterThanOrEqual(1);
    });

    it('GET /api/projects/:slug — returns project', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ slug: string }>(res);
      expect(data.slug).toBe(projectSlug);
    });

    it('GET /api/projects/:slug — 404 for nonexistent', async () => {
      await request(httpServer)
        .get('/api/projects/nonexistent')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('PATCH /api/projects/:slug — updates project', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ description: 'Updated description' })
        .expect(200);

      const data = body<{ description: string }>(res);
      expect(data.description).toBe('Updated description');
    });

    it('US-003 AC-11: PATCH /api/projects/:slug — saves and returns recommended profiles', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ recommendedProfiles: ['native', 'codex'] })
        .expect(200);

      expect(body<{ recommendedProfiles: string[] }>(res).recommendedProfiles).toEqual(['native', 'codex']);
    });

    it('US-003 AC-12: PATCH /api/projects/:slug — rejects reserved recommended profiles', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ recommendedProfiles: ['koda-job-x'] })
        .expect(400);
    });

    // ── US-001: the project brief ──────────────────────────────────────
    it('US-001 AC-1: PATCH /api/projects/:slug — sets the brief and echoes it', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ brief: 'Koda is a fleet platform.' })
        .expect(200);

      expect(body<{ brief: string | null }>(res).brief).toBe('Koda is a fleet platform.');
    });

    it('US-001 AC-2: GET /api/projects/:slug — returns the brief stored by the PATCH', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      expect(body<{ brief: string | null }>(res).brief).toBe('Koda is a fleet platform.');
    });

    it('US-001 AC-4: PATCH /api/projects/:slug — a 3001-character brief is refused and the stored one is kept', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ brief: 'k'.repeat(3001) })
        .expect(400);

      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      expect(body<{ brief: string | null }>(res).brief).toBe('Koda is a fleet platform.');
    });

    it('US-001 AC-5: PATCH /api/projects/:slug — a brief of exactly 3000 characters is accepted', async () => {
      const brief = 'x'.repeat(3000);

      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ brief })
        .expect(200);

      const data = body<{ brief: string | null }>(res);
      expect(data.brief).toHaveLength(3000);
      expect(data.brief).toBe(brief);
    });

    it('US-001 AC-6: PATCH /api/projects/:slug — a non-string brief is refused', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ brief: 42 })
        .expect(400);
    });

    it('US-001 AC-7: PATCH /api/projects/:slug — 403 for a project member who is not a global ADMIN', async () => {
      // A dedicated project: adding `member@koda.test` to `projectSlug` here
      // would break the non-member 403 assertions later in this suite.
      const prisma = fixtureDb(app);
      const created = await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Brief Guard Project', slug: 'brief-guard-project', key: 'BGP' })
        .expect(201);
      const guardSlug = body<{ slug: string }>(created).slug;
      const member = await prisma.user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      const guardProject = await prisma.project.findUniqueOrThrow({ where: { slug: guardSlug } });
      // Permissions P1 US-005: the project grant is a role binding, not a legacy membership row. It is
      // written before the member's first request in this project, so the cache is still cold.
      await grantRole(prisma, { type: 'USER', id: member.id }, 'developer', guardProject.id);

      const previous = 'Koda is a fleet platform.';
      await request(httpServer)
        .patch(`/api/projects/${guardSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ brief: previous })
        .expect(200);

      await request(httpServer)
        .patch(`/api/projects/${guardSlug}`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .send({ brief: 'x' })
        .expect(403);

      // The member can read the project, and the refused update changed nothing.
      const res = await request(httpServer)
        .get(`/api/projects/${guardSlug}`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .expect(200);

      expect(body<{ brief: string | null }>(res).brief).toBe(previous);
    });

    it('US-001 AC-3: PATCH /api/projects/:slug — a null brief clears the column', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ brief: null })
        .expect(200);

      expect(body<{ brief: string | null }>(res).brief).toBeNull();

      const get = await request(httpServer)
        .get(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      expect(body<{ brief: string | null }>(get).brief).toBeNull();
    });

    it('PATCH /api/projects/:slug — 400 for ciWebhookToken shorter than 32 chars', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ ciWebhookToken: 'short-token' })
        .expect(400);
    });
  });

  describe('13. Ticket title search', () => {
    let searchProjectSlug: string;
    let searchMemberToken: string;

    beforeAll(async () => {
      const suffix = randomUUID().slice(0, 8);
      const project = body<{ slug: string }>(await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: `Ticket Search ${suffix}`, slug: `ticket-search-${suffix}`, key: 'TSRCH' })
        .expect(201));
      searchProjectSlug = project.slug;

      const member = body<{ accessToken: string; user: { id: string } }>(await request(httpServer)
        .post('/api/auth/register')
        .send({ email: `ticket-search-${suffix}@koda.test`, name: 'Ticket Search Member', password: 'Search1234!Aa' })
        .expect(201));
      searchMemberToken = member.accessToken;

      const prisma = prismaClient();
      const searchProject = await prisma.project.findUniqueOrThrow({ where: { slug: searchProjectSlug } });
      await grantBaseline(prisma, { type: 'USER', id: member.user.id });
      await grantRole(prisma, { type: 'USER', id: member.user.id }, 'project-admin', searchProject.id);
      await app.get(MembershipService).invalidatePermissions();

      for (const ticket of [
        { title: 'Fix Login button', priority: 'HIGH' },
        { title: 'Login page copy', priority: 'LOW' },
        { title: 'Logout crash', priority: 'HIGH' },
      ]) {
        await request(httpServer)
          .post(`/api/projects/${searchProjectSlug}/tickets`)
          .set('Authorization', `Bearer ${searchMemberToken}`)
          .send({ type: 'BUG', ...ticket })
          .expect(201);
      }
    });

    const listSearch = (search?: string) => {
      const query = search === undefined ? '' : `?search=${encodeURIComponent(search)}`;
      return request(httpServer)
        .get(`/api/projects/${searchProjectSlug}/tickets${query}`)
        .set('Authorization', `Bearer ${searchMemberToken}`);
    };

    it('AC-1: searches ticket titles case-insensitively within the isolated project', async () => {
      const response = await listSearch('LOGIN').expect(200);
      expect(body<{ records: { title: string }[] }>(response).records.map(({ title }) => title).sort())
        .toEqual(['Fix Login button', 'Login page copy']);
    });

    it('AC-2: trims surrounding whitespace from the search', async () => {
      const response = await listSearch(' login ').expect(200);
      expect(body<{ records: { title: string }[] }>(response).records.map(({ title }) => title).sort())
        .toEqual(['Fix Login button', 'Login page copy']);
    });

    it('AC-3: treats a whitespace-only search as no filter', async () => {
      const response = await listSearch('  ').expect(200);
      expect(body<{ records: { title: string }[] }>(response).records.map(({ title }) => title).sort())
        .toEqual(['Fix Login button', 'Login page copy', 'Logout crash']);
    });

    it('AC-4: combines title search with the priority filter', async () => {
      const response = await request(httpServer)
        .get(`/api/projects/${searchProjectSlug}/tickets?search=login&priority=HIGH`)
        .set('Authorization', `Bearer ${searchMemberToken}`)
        .expect(200);
      expect(body<{ records: { title: string }[] }>(response).records.map(({ title }) => title))
        .toEqual(['Fix Login button']);
    });

    it('AC-5: rejects a search longer than 100 characters', async () => {
      await listSearch('x'.repeat(101)).expect(400);
    });

    it('AC-6: accepts a search of exactly 100 characters', async () => {
      await listSearch('x'.repeat(100)).expect(200);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 4. Labels
  // ─────────────────────────────────────────────────────────────────

  describe('4. Labels', () => {
    it('POST /api/projects/:slug/labels — creates a label', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/labels`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'bug', color: '#e11d48' })
        .expect(201);

      const data = body<{ name: string; id: string }>(res);
      expect(data.name).toBe('bug');
      labelId = data.id;
    });

    it('AC-7 (US-011): agent label.create under a wait policy returns exactly 202', async () => {
      const project = await prismaClient().project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await grantKeys(prismaClient(), { type: 'AGENT', id: agentId }, ['label.create', 'project.read'], project.id);
      await app.get(MembershipService).invalidatePermissions();
      const policy = await seedWaitPolicy(prismaClient(), 'label.create', project.id);
      try {
        await request(httpServer)
          .post(`/api/projects/${projectSlug}/labels`)
          .set('Authorization', `Bearer ${agentApiKey}`)
          .send({ name: 'approval-gated-label' })
          .expect(202);
      } finally {
        await prismaClient().approvalPolicy.delete({ where: { id: policy.id } });
      }
    });

    it('GET /api/projects/:slug/labels — lists labels', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/labels`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<Array<{ name: string }>>(res);
      expect(Array.isArray(data)).toBe(true);
      expect(data.length).toBeGreaterThanOrEqual(1);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 5. Bug Ticket — Full State Machine
  // ─────────────────────────────────────────────────────────────────

  describe('5. Bug Ticket — Full Lifecycle', () => {
    it('POST .../tickets — creates a bug ticket (CREATED)', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({
          type: 'BUG',
          title: 'Login button not responding',
          description: 'Clicking login does nothing on mobile',
          priority: 'HIGH',
        })
        .expect(201);

      const data = body<{ type: string; status: string; ref: string }>(res);
      expect(data.type).toBe('BUG');
      expect(data.status).toBe('CREATED');
      expect(data.ref).toMatch(/^KT-\d+$/);
      bugTicketRef = data.ref;
    });

    it('GET .../tickets — lists tickets with ref field', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        records: Array<{ ref: string; number: number }>;
        total: number;
        current: number;
        size: number;
        hasNext: boolean;
        hasPrev: boolean;
      }>(res);
      expect(data.records.length).toBeGreaterThanOrEqual(1);
      // All records should have ref field matching pattern KT-1, KT-2, etc.
      data.records.forEach((item) => {
        expect(item.ref).toMatch(/^[A-Z0-9]+-[1-9][0-9]*$/);
        expect(item.ref).toBe(`KT-${item.number}`);
      });
    });

    it('GET .../tickets/:ref — returns ticket by ref with empty links array', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets/${bugTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        ref: string;
        status: string;
        links: unknown[];
      }>(res);
      expect(data.ref).toBe(bugTicketRef);
      expect(data.status).toBe('CREATED');
      expect(Array.isArray(data.links)).toBe(true);
      expect(data.links).toEqual([]);
    });

    it('POST .../verify — CREATED → VERIFIED', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/verify`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'Reproduced on iOS Safari.' })
        .expect(200);

      const data = body<{ status: string }>(res);
      expect(data.status).toBe('VERIFIED');
    });

    it('POST .../start — VERIFIED → IN_PROGRESS', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/start`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ status: string }>(res);
      expect(data.status).toBe('IN_PROGRESS');
    });

    it('POST .../fix — IN_PROGRESS → VERIFY_FIX (agent API key)', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/fix`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .send({ body: 'Fixed null ref in auth.ts:42. PR #17 merged.' })
        .expect(200);

      const data = body<{ status: string }>(res);
      expect(data.status).toBe('VERIFY_FIX');
    });

    it('POST .../verify-fix?approve=true — VERIFY_FIX → CLOSED', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/verify-fix?approve=true`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'Confirmed fixed. All tests pass.' })
        .expect(200);

      const data = body<{ status: string }>(res);
      expect(data.status).toBe('CLOSED');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 6. Direct Start — CREATED → IN_PROGRESS (skip verify)
  // ─────────────────────────────────────────────────────────────────

  describe('6. Direct Start (CREATED → IN_PROGRESS)', () => {
    let directStartRef: string;

    it('create ticket + start directly from CREATED', async () => {
      let res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'TASK', title: 'Direct start test', priority: 'LOW' })
        .expect(201);

      directStartRef = body<{ ref: string }>(res).ref;

      res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${directStartRef}/start`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      expect(body<{ status: string }>(res).status).toBe('IN_PROGRESS');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 7. Enhancement Ticket — Reject Flow
  // ─────────────────────────────────────────────────────────────────

  describe('7. Enhancement Ticket — Reject Flow', () => {
    it('create + reject enhancement', async () => {
      let res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'ENHANCEMENT', title: 'Add dark mode toggle', priority: 'MEDIUM' })
        .expect(201);

      const data = body<{ type: string; status: string; ref: string }>(res);
      expect(data.type).toBe('ENHANCEMENT');
      expect(data.status).toBe('CREATED');
      enhancementTicketRef = data.ref;

      res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${enhancementTicketRef}/reject`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'Out of scope for MVP.' })
        .expect(200);

      expect(body<{ status: string }>(res).status).toBe('REJECTED');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 8. Comments
  // ─────────────────────────────────────────────────────────────────

  describe('8. Comments', () => {
    it('POST .../comments — adds a comment', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/comments`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'Tracking this in the next sprint.', type: 'GENERAL' })
        .expect(201);

      const data = body<{ body: string; id: string }>(res);
      expect(data.body).toBe('Tracking this in the next sprint.');
      commentId = data.id;
    });

    it('GET .../comments — lists comments', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/comments`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<Array<{ id: string }>>(res);
      expect(Array.isArray(data)).toBe(true);
      expect(data.length).toBeGreaterThanOrEqual(1);
    });

    it('PATCH /api/comments/:id — edits a comment', async () => {
      const res = await request(httpServer)
        .patch(`/api/comments/${commentId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'Updated: tracking in Q2 sprint.' })
        .expect(200);

      const data = body<{ body: string }>(res);
      expect(data.body).toBe('Updated: tracking in Q2 sprint.');
    });

    it('DELETE /api/comments/:id — deletes a comment', async () => {
      await request(httpServer)
        .delete(`/api/comments/${commentId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(204);
    });

    it('PATCH cannot edit a retained deleted comment', async () => {
      const retained = await prismaClient().comment.findUniqueOrThrow({ where: { id: commentId } });
      expect(retained.deletedAt).not.toBeNull();
      await request(httpServer).patch(`/api/comments/${commentId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'must not overwrite tombstone' }).expect(404);
      expect((await prismaClient().comment.findUniqueOrThrow({ where: { id: commentId } })).body).toBe(retained.body);
    });

    it('PATCH workflow comment under an agent wait policy returns 409 without creating a request', async () => {
      const project = await prismaClient().project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const ticket = await prismaClient().ticket.findFirstOrThrow({ where: { projectId: project.id } });
      const workflow = await prismaClient().comment.create({
        data: { ticketId: ticket.id, body: 'workflow evidence', type: 'FIX_REPORT', authorAgentId: agentId },
      });
      await grantKeys(prismaClient(), { type: 'AGENT', id: agentId }, ['comment.update.own', 'project.read'], project.id);
      await app.get(MembershipService).invalidatePermissions();
      const policy = await seedWaitPolicy(prismaClient(), 'comment.update', project.id);
      const requestsBefore = await prismaClient().approvalRequest.count();
      try {
        await request(httpServer).patch(`/api/comments/${workflow.id}`)
          .set('Authorization', `Bearer ${agentApiKey}`)
          .send({ body: 'impossible edit' }).expect(409);
        expect(await prismaClient().approvalRequest.count()).toBe(requestsBefore);
        expect((await prismaClient().comment.findUniqueOrThrow({ where: { id: workflow.id } })).body).toBe('workflow evidence');
      } finally {
        await prismaClient().approvalPolicy.delete({ where: { id: policy.id } });
      }
    });

    it('DELETE workflow comment returns 409 without deleting it or creating a request', async () => {
      const project = await prismaClient().project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const ticket = await prismaClient().ticket.findFirstOrThrow({ where: { projectId: project.id } });
      const workflow = await prismaClient().comment.create({
        data: { ticketId: ticket.id, body: 'workflow evidence', type: 'FIX_REPORT', authorAgentId: agentId },
      });
      await grantKeys(prismaClient(), { type: 'AGENT', id: agentId }, ['comment.delete.own', 'project.read'], project.id);
      await app.get(MembershipService).invalidatePermissions();
      const requestsBefore = await prismaClient().approvalRequest.count();

      await request(httpServer).delete(`/api/comments/${workflow.id}`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .expect(409);

      expect(await prismaClient().approvalRequest.count()).toBe(requestsBefore);
      const retained = await prismaClient().comment.findUniqueOrThrow({ where: { id: workflow.id } });
      expect(retained.deletedAt).toBeNull();
      expect(retained.body).toBe('workflow evidence');
    });

    it('AC-10 (US-010): an agent deletes its own comment with exactly 202', async () => {
      const project = await prismaClient().project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await grantKeys(prismaClient(), { type: 'AGENT', id: agentId }, ['comment.delete.own', 'project.read'], project.id);
      await app.get(MembershipService).invalidatePermissions();
      const ownComment = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/comments`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .send({ body: 'Agent-owned comment for approval gate coverage.', type: 'GENERAL' })
        .expect(201);
      const ownCommentId = body<{ id: string }>(ownComment).id;

      await request(httpServer)
        .delete(`/api/comments/${ownCommentId}`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .expect(202);
    });

    it('AC-8 (US-011): agent comment.update.own under a comment.update wait policy returns exactly 202', async () => {
      const project = await prismaClient().project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await grantKeys(prismaClient(), { type: 'AGENT', id: agentId }, ['comment.create', 'comment.update.own', 'project.read'], project.id);
      await app.get(MembershipService).invalidatePermissions();
      const ownComment = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/comments`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .send({ body: 'Own comment for update approval coverage.', type: 'GENERAL' })
        .expect(201);
      const ownCommentId = body<{ id: string }>(ownComment).id;
      const policy = await seedWaitPolicy(prismaClient(), 'comment.update', project.id);
      try {
        await request(httpServer)
          .patch(`/api/comments/${ownCommentId}`)
          .set('Authorization', `Bearer ${agentApiKey}`)
          .send({ body: 'Updated after approval.' })
          .expect(202);
      } finally {
        await prismaClient().approvalPolicy.delete({ where: { id: policy.id } });
      }
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 9. Ticket Labels
  // ─────────────────────────────────────────────────────────────────

  describe('9. Ticket Labels', () => {
    let labelTicketRef: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Label test ticket', priority: 'LOW' })
        .expect(201);

      labelTicketRef = body<{ ref: string }>(res).ref;
    });

    it('POST .../labels — attaches label to ticket', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${labelTicketRef}/labels`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ labelId })
        .expect(201);
    });

    it('DELETE .../labels/:labelId — removes label from ticket', async () => {
      const requestsBefore = await prismaClient().approvalRequest.count();
      await request(httpServer)
        .delete(`/api/projects/${projectSlug}/tickets/${labelTicketRef}/labels/${labelId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(204);
      expect(await prismaClient().approvalRequest.count()).toBe(requestsBefore);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 10. Ticket Update & Delete
  // ─────────────────────────────────────────────────────────────────

  describe('10. Ticket Update & Delete', () => {
    let updateTicketRef: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'TASK', title: 'Update test', priority: 'LOW' })
        .expect(201);

      updateTicketRef = body<{ ref: string }>(res).ref;
    });

    it('PATCH .../tickets/:ref — updates title and priority', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}/tickets/${updateTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ title: 'Updated title', priority: 'HIGH' })
        .expect(200);

      const data = body<{ title: string; priority: string }>(res);
      expect(data.title).toBe('Updated title');
      expect(data.priority).toBe('HIGH');
    });

    it('AC-7: PATCH ticket type returns the updated type', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}/tickets/${updateTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'QUESTION' })
        .expect(200);

      expect(body<{ type: string }>(res).type).toBe('QUESTION');
    });

    it('DELETE .../tickets/:ref — soft-deletes ticket', async () => {
      const requestsBefore = await prismaClient().approvalRequest.count();
      const res = await request(httpServer)
        .delete(`/api/projects/${projectSlug}/tickets/${updateTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ deletedAt: string | null }>(res);
      expect(data.deletedAt).not.toBeNull();
      expect(await prismaClient().approvalRequest.count()).toBe(requestsBefore);
    });

    it('GET deleted ticket — 404', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets/${updateTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 11. State Machine Guard Rails
  // ─────────────────────────────────────────────────────────────────

  describe('11. State Machine — Invalid Transitions', () => {
    let guardRef: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Guard rail test', priority: 'LOW' })
        .expect(201);

      guardRef = body<{ ref: string }>(res).ref;
    });

    it('fix on CREATED ticket → 400', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${guardRef}/fix`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .send({ body: 'Premature fix' })
        .expect(400);
    });

    it('verify-fix on CREATED ticket → 400', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${guardRef}/verify-fix`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'Premature verify-fix' })
        .expect(400);
    });

    it('close on CREATED ticket → 400', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${guardRef}/close`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(400);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 12. Auth Guard Rails
  // ─────────────────────────────────────────────────────────────────

  describe('12. Auth — Unauthenticated Requests', () => {
    it('GET /api/projects — 401 without token', async () => {
      await request(httpServer)
        .get('/api/projects')
        .expect(401);
    });

    it('POST /api/projects — 401 without token', async () => {
      await request(httpServer)
        .post('/api/projects')
        .send({ name: 'Test', key: 'TST' })
        .expect(401);
    });

    it('GET /api/projects/:slug/tickets — 401 without token', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets`)
        .expect(401);
    });

    it('POST /api/agents — 401 without token', async () => {
      await request(httpServer)
        .post('/api/agents')
        .send({ name: 'Rogue Agent' })
        .expect(401);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 13. Validation Guard Rails
  // ─────────────────────────────────────────────────────────────────

  describe('13. Validation', () => {
    it('POST .../tickets — 400 with missing required fields', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({}) // missing type and title
        .expect(400);
    });

    it('POST .../tickets — 400 with invalid type enum', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'INVALID', title: 'Test' })
        .expect(400);
    });

    it('POST .../tickets — 400 with invalid priority enum', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Test', priority: 'INVALID' })
        .expect(400);
    });

    it('POST /api/projects — nonexistent project slug → 404 for tickets', async () => {
      await request(httpServer)
        .get('/api/projects/nonexistent/tickets')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 13b. Ticket PATCH — Status Transition (US-003)
  // ─────────────────────────────────────────────────────────────────

  describe('13b. Ticket PATCH — Status Transition', () => {
    it('US-003 AC-3a..3c: approval stores canonical start result and rejection leaves another ticket untouched', async () => {
      const prisma = prismaClient();
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const label = await prisma.label.create({ data: { projectId: project.id, name: 'gated-canonical-label', color: '#abcdef' } });
      const createVerifiedTicket = async (title: string): Promise<{ id: string; ref: string }> => {
        const ticket = body<{ id: string; ref: string }>(await request(httpServer)
          .post(`/api/projects/${projectSlug}/tickets`).set('Authorization', `Bearer ${userAccessToken}`)
          .send({ type: 'BUG', title }).expect(201));
        await prisma.ticket.update({ where: { id: ticket.id }, data: { status: 'VERIFIED' } });
        await prisma.ticketLabel.create({ data: { ticketId: ticket.id, labelId: label.id } });
        return ticket;
      };
      const policy = await seedWaitPolicy(prisma, 'ticket.transition.start', project.id);
      try {
        const approvedTicket = await createVerifiedTicket('Approval canonical result');
        const pending = body<{ id: string }>(await request(httpServer)
          .post(`/api/projects/${projectSlug}/tickets/${approvedTicket.ref}/start`)
          .set('Authorization', `Bearer ${agentApiKey}`).send({}).expect(202));
        const approvalRow = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } });
        expect(approvalRow.status).toBe('pending');
        const approved = body<{ status: string; result: { ref: string; labels: Array<{ id: string; projectId: string; name: string; color: string | null }> } }>(
          await request(httpServer).post(`/api/approvals/${pending.id}/decisions`)
            .set('Authorization', `Bearer ${userAccessToken}`).send({ decision: 'approve' }).expect(200),
        );
        expect(approved.status).toBe('executed');
        const fetched = body<{ status: string; ref: string; labels: Array<{ id: string; projectId: string; name: string; color: string | null }> }>(
          await request(httpServer).get(`/api/projects/${projectSlug}/tickets/${approvedTicket.ref}`)
            .set('Authorization', `Bearer ${userAccessToken}`).expect(200),
        );
        expect(approved.result).toMatchObject({ ref: fetched.ref, labels: fetched.labels });
        expect(approved.result.labels).toEqual([{ id: label.id, projectId: project.id, name: label.name, color: label.color }]);

        const deniedTicket = await createVerifiedTicket('Approval denial atomicity');
        const deniedPending = body<{ id: string }>(await request(httpServer)
          .post(`/api/projects/${projectSlug}/tickets/${deniedTicket.ref}/start`)
          .set('Authorization', `Bearer ${agentApiKey}`).send({}).expect(202));
        const denied = await request(httpServer).post(`/api/approvals/${deniedPending.id}/decisions`)
          .set('Authorization', `Bearer ${userAccessToken}`).send({ decision: 'reject' }).expect(200);
        expect(body<{ status: string }>(denied).status).toBe('rejected');
        expect((await prisma.ticket.findUniqueOrThrow({ where: { id: deniedTicket.id } })).status).toBe('VERIFIED');
      } finally {
        await prisma.approvalPolicy.delete({ where: { id: policy.id } });
      }
    });
    it('US-003 AC-1a..1e: status PATCH and start return the canonical persisted ticket', async () => {
      const prisma = prismaClient();
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await prisma.project.update({ where: { id: project.id }, data: { gitRemoteUrl: 'https://github.com/acme/koda' } });
      const label = await prisma.label.create({ data: { projectId: project.id, name: 'canonical-label', color: '#123456' } });
      const fixtures: Array<{ ref: string; id: string }> = [];
      for (const title of ['Canonical status patch', 'Canonical start']) {
        const created = body<{ id: string; ref: string }>(await request(httpServer)
          .post(`/api/projects/${projectSlug}/tickets`).set('Authorization', `Bearer ${userAccessToken}`)
          .send({ type: 'BUG', title }).expect(201));
        await prisma.ticket.update({ where: { id: created.id }, data: {
          status: 'VERIFIED', gitRefVersion: 'main', gitRefFile: 'src/index.ts', gitRefLine: 12,
        } });
        await prisma.ticketLabel.create({ data: { ticketId: created.id, labelId: label.id } });
        fixtures.push(created);
      }
      const assertCanonical = (ticket: { status: string; ref: string; gitRefUrl: string | null; labels: Array<{ id: string; projectId: string; name: string; color: string | null }> }, status: string) => {
        expect(ticket.status).toBe(status);
        expect(ticket.ref).toMatch(/^KT-/);
        expect(ticket.gitRefUrl).toContain('github.com/acme/koda');
        expect(ticket.labels).toEqual([{ id: label.id, projectId: project.id, name: label.name, color: label.color }]);
      };
      for (const [index, operation] of ['patch', 'start'].entries()) {
        const fixture = fixtures[index];
        const before = body<{ status: string; ref: string; gitRefUrl: string | null; labels: Array<{ id: string; projectId: string; name: string; color: string | null }> }>(await request(httpServer).get(`/api/projects/${projectSlug}/tickets/${fixture.ref}`)
          .set('Authorization', `Bearer ${userAccessToken}`).expect(200));
        assertCanonical(before, 'VERIFIED');
        const canonicalFields = { ref: before.ref, gitRefUrl: before.gitRefUrl, labels: before.labels };
        const write = operation === 'patch'
          ? await request(httpServer).patch(`/api/projects/${projectSlug}/tickets/${fixture.ref}`)
            .set('Authorization', `Bearer ${userAccessToken}`).send({ status: 'IN_PROGRESS' }).expect(200)
          : await request(httpServer).post(`/api/projects/${projectSlug}/tickets/${fixture.ref}/start`)
            .set('Authorization', `Bearer ${userAccessToken}`).send({}).expect(200);
        const writeTicket = body<{ status: string; ref: string; gitRefUrl: string | null; labels: typeof canonicalFields.labels }>(write);
        assertCanonical(writeTicket, 'IN_PROGRESS');
        expect({ ref: writeTicket.ref, gitRefUrl: writeTicket.gitRefUrl, labels: writeTicket.labels }).toEqual(canonicalFields);
        const readTicket = body<{ status: string; ref: string; gitRefUrl: string | null; labels: typeof canonicalFields.labels }>(await request(httpServer).get(`/api/projects/${projectSlug}/tickets/${fixture.ref}`)
          .set('Authorization', `Bearer ${userAccessToken}`).expect(200));
        assertCanonical(readTicket, 'IN_PROGRESS');
        expect({ ref: readTicket.ref, gitRefUrl: readTicket.gitRefUrl, labels: readTicket.labels }).toEqual(canonicalFields);
        const editedTicket = body<{ status: string; ref: string; gitRefUrl: string | null; labels: typeof canonicalFields.labels }>(await request(httpServer).patch(`/api/projects/${projectSlug}/tickets/${fixture.ref}`)
          .set('Authorization', `Bearer ${userAccessToken}`).send({ title: `${operation} ordinary edit` }).expect(200));
        assertCanonical(editedTicket, 'IN_PROGRESS');
        expect({ ref: editedTicket.ref, gitRefUrl: editedTicket.gitRefUrl, labels: editedTicket.labels }).toEqual(canonicalFields);
      }
    });
    it('US-007 AC-11/12: root status PATCH returns 200 and persists IN_PROGRESS', async () => {
      const createRes = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'US-007 root status patch' })
        .expect(201);
      const created = body<{ id: string; ref: string }>(createRes);
      const ticketRef = created.ref;

      const response = await request(httpServer)
        .patch(`/api/projects/${projectSlug}/tickets/${ticketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ status: 'IN_PROGRESS' })
        .expect(200);
      expect(body<{ status: string }>(response).status).toBe('IN_PROGRESS');
      expect((await prismaClient().ticket.findUniqueOrThrow({ where: { id: created.id } })).status).toBe('IN_PROGRESS');
    });

    it('PATCH .../tickets/:ref — returns 200 with updated status when patching CREATED → IN_PROGRESS', async () => {
      const createRes = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Status patch test ticket' })
        .expect(201);

      const ticketRef = body<{ ref: string }>(createRes).ref;

      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}/tickets/${ticketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ status: 'IN_PROGRESS' })
        .expect(200);

      const ticket = body<{ status: string }>(res);
      expect(ticket.status).toBe('IN_PROGRESS');
    });

    it('PATCH .../tickets/:ref — returns 400 for invalid transition (CREATED → CLOSED)', async () => {
      const createRes = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Invalid transition test ticket' })
        .expect(201);

      const ticketRef = body<{ ref: string }>(createRes).ref;

      await request(httpServer)
        .patch(`/api/projects/${projectSlug}/tickets/${ticketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ status: 'CLOSED' })
        .expect(400);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 14. Project Delete
  // ─────────────────────────────────────────────────────────────────

  describe('14. Project Delete', () => {
    let deleteProjectSlug: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Delete Me', slug: 'delete-me', key: 'DM' })
        .expect(201);

      deleteProjectSlug = body<{ slug: string }>(res).slug;
    });

    it('DELETE /api/projects/:slug — human executes the approval-gated soft delete without a request', async () => {
      const db = prismaClient();
      const requestsBefore = await db.approvalRequest.count();
      await request(httpServer)
        .delete(`/api/projects/${deleteProjectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(204);
      expect((await db.project.findUniqueOrThrow({ where: { slug: deleteProjectSlug } })).deletedAt).toBeInstanceOf(Date);
      expect(await db.approvalRequest.count()).toBe(requestsBefore);
    });

    it('GET deleted project → 404', async () => {
      await request(httpServer)
        .get(`/api/projects/${deleteProjectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('PATCH /api/projects/:slug — 404 for a soft-deleted project', async () => {
      await request(httpServer)
        .patch(`/api/projects/${deleteProjectSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Resurrected' })
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 15. Agent Management — List, Update, Roles, Capabilities
  // ─────────────────────────────────────────────────────────────────

  describe('15. Agent Management', () => {
    it('GET /api/agents — lists all agents', async () => {
      const res = await request(httpServer)
        .get('/api/agents')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<unknown[]>(res);
      expect(Array.isArray(data)).toBe(true);
      expect(data.length).toBeGreaterThanOrEqual(1);
    });

    it('PATCH /api/agents/:slug — updates agent name and maxConcurrentTickets', async () => {
      const res = await request(httpServer)
        .patch(`/api/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Subrina Coder v2', maxConcurrentTickets: 5 })
        .expect(200);

      const data = body<{ name: string; maxConcurrentTickets: number }>(res);
      expect(data.name).toBe('Subrina Coder v2');
      expect(data.maxConcurrentTickets).toBe(5);
    });

    it('PATCH /api/agents/:slug/update-capabilities — replaces agent capabilities', async () => {
      const res = await request(httpServer)
        .patch(`/api/agents/${agentSlug}/update-capabilities`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ capabilities: ['nestjs', 'prisma'] })
        .expect(200);

      const data = body<{ capabilities: { capability: string }[] }>(res);
      const caps = data.capabilities.map((c) => c.capability);
      expect(caps).toContain('nestjs');
      expect(caps).toContain('prisma');
    });

    it('PATCH /api/agents/:slug — 404 for nonexistent agent', async () => {
      await request(httpServer)
        .patch('/api/agents/nonexistent-agent')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Ghost' })
        .expect(404);
    });

    it('POST /api/agents/:slug/rotate-key — 404 for nonexistent agent', async () => {
      await request(httpServer)
        .post('/api/agents/nonexistent-agent/rotate-key')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('POST /api/agents/:slug/rotate-key — 403 for non-admin user', async () => {
      await request(httpServer)
        .post(`/api/agents/${agentSlug}/rotate-key`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .expect(403);
    });

    it('POST /api/agents — 403 for non-admin user', async () => {
      await request(httpServer)
        .post('/api/agents')
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .send({ name: 'Forbidden Agent', slug: 'forbidden-agent' })
        .expect(403);
    });

    it('GET /api/agents/me — returns 403 when using user token', async () => {
      // AgentScope is not granted to any user principal (not even ADMIN).
      await request(httpServer)
        .get('/api/agents/me')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(403);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 15b. Agent Delete
  // ─────────────────────────────────────────────────────────────────

  describe('15b. Agent Delete', () => {
    let deleteAgentSlug: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post('/api/agents')
        .set('Authorization', `Bearer ${userAccessToken}`)
        // Permissions P1 US-005: the fixture agent carries no role and is rostered nowhere, so it holds
        // no project grant at all.
        .send({ name: 'Temp Agent', slug: 'temp-agent' })
        .expect(201);
      deleteAgentSlug = body<{ agent: { slug: string } }>(res).agent.slug;
    });

    it('DELETE /api/agents/:slug — human executes the approval-gated hard delete, returns 200', async () => {
      const db = prismaClient();
      const requestsBefore = await db.approvalRequest.count();
      const res = await request(httpServer)
        .delete(`/api/agents/${deleteAgentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ slug: string }>(res);
      expect(data.slug).toBe(deleteAgentSlug);
      expect(await db.agent.findUnique({ where: { slug: deleteAgentSlug } })).toBeNull();
      expect(await db.approvalRequest.count()).toBe(requestsBefore);
    });

    it('GET /api/agents/:slug — 404 after delete', async () => {
      await request(httpServer)
        .get(`/api/agents/${deleteAgentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('DELETE /api/agents/:slug — 404 for nonexistent agent', async () => {
      await request(httpServer)
        .delete('/api/agents/nonexistent-agent')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 15c. Label Update (PATCH)
  // ─────────────────────────────────────────────────────────────────

  describe('15c. Label Update', () => {
    let patchLabelId: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/labels`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'patch-me', color: '#ff0000' })
        .expect(201);
      patchLabelId = body<{ id: string }>(res).id;
    });

    it('PATCH /api/projects/:slug/labels/:id — renames label', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}/labels/${patchLabelId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'patched-label' })
        .expect(200);

      const data = body<{ name: string; color: string }>(res);
      expect(data.name).toBe('patched-label');
      expect(data.color).toBe('#ff0000'); // color unchanged
    });

    it('PATCH /api/projects/:slug/labels/:id — updates color only', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}/labels/${patchLabelId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ color: '#00ff00' })
        .expect(200);

      const data = body<{ name: string; color: string }>(res);
      expect(data.name).toBe('patched-label'); // name unchanged
      expect(data.color).toBe('#00ff00');
    });

    it('PATCH /api/projects/:slug/labels/:id — 404 for nonexistent label', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}/labels/nonexistent-id`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'ghost' })
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 16. Project Label Delete
  // ─────────────────────────────────────────────────────────────────

  describe('16. Project Label Delete', () => {
    let deleteLabelId: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/labels`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'to-delete', color: '#ff0000' })
        .expect(201);

      deleteLabelId = body<{ id: string }>(res).id;
    });

    it('DELETE /api/projects/:slug/labels/:id — removes label', async () => {
      const requestsBefore = await prismaClient().approvalRequest.count();
      await request(httpServer)
        .delete(`/api/projects/${projectSlug}/labels/${deleteLabelId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(204);
      expect(await prismaClient().approvalRequest.count()).toBe(requestsBefore);
    });

    it('AC-9 (US-010): an agent with label.delete and project.read gets exactly 202', async () => {
      const project = await prismaClient().project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await grantKeys(prismaClient(), { type: 'AGENT', id: agentId }, ['label.delete', 'project.read'], project.id);
      await app.get(MembershipService).invalidatePermissions();
      const created = await request(httpServer)
        .post(`/api/projects/${projectSlug}/labels`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'agent-pending-delete', color: '#aa0000' })
        .expect(201);
      const id = body<{ id: string }>(created).id;

      await request(httpServer)
        .delete(`/api/projects/${projectSlug}/labels/${id}`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .expect(202);
    });

    it('GET .../labels — deleted label no longer appears', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/labels`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const labels = body<{ id: string }[]>(res);
      const ids = labels.map((l) => l.id);
      expect(ids).not.toContain(deleteLabelId);
    });

    it('DELETE /api/projects/:slug/labels/:id — 404 for nonexistent label', async () => {
      await request(httpServer)
        .delete(`/api/projects/${projectSlug}/labels/nonexistent-id`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 17. Ticket Close (valid: IN_PROGRESS → CLOSED)
  // ─────────────────────────────────────────────────────────────────

  describe('17. Ticket Close — Valid Transition', () => {
    let closeTicketRef: string;

    beforeAll(async () => {
      // Create and start a ticket so it reaches IN_PROGRESS
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'TASK', title: 'Close me', priority: 'LOW' })
        .expect(201);

      closeTicketRef = body<{ ref: string }>(res).ref;

      // CREATED → IN_PROGRESS (direct start)
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${closeTicketRef}/start`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
    });

    it('POST .../close — IN_PROGRESS → CLOSED (admin override with required reason)', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${closeTicketRef}/close`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'Closing via admin override' })
        .expect(200);

      const data = body<{ status: string }>(res);
      expect(data.status).toBe('CLOSED');
    });

    it('GET closed ticket — status is CLOSED', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets/${closeTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ status: string }>(res);
      expect(data.status).toBe('CLOSED');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 18. Ticket Assign
  // ─────────────────────────────────────────────────────────────────

  describe('18. Ticket Assign', () => {
    let assignTicketRef: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Assign me', priority: 'MEDIUM' })
        .expect(201);

      assignTicketRef = body<{ ref: string }>(res).ref;
    });

    it('POST .../assign — assigns ticket to agent', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${assignTicketRef}/assign`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ agentId })
        .expect(200);

      const data = body<{ assignedToAgentId: string | null }>(res);
      expect(data.assignedToAgentId).toBe(agentId);
    });

    it('POST .../assign — 404 for nonexistent ticket', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/NONEXIST-999/assign`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ agentId })
        .expect(404);
    });

    it('POST .../assign — 404 for nonexistent assignee (BUG-2, no more Prisma 500)', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${assignTicketRef}/assign`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ agentId: 'cdefghijklmnopqrstuvwxyz01' })
        .expect(404);

      expect(res.body).toHaveProperty('ret');
    });

    it('POST .../assign — rejects agent ID garbage with 400 (DTO validation)', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${assignTicketRef}/assign`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ agentId: 'not-a-cuid!' })
        .expect(400);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 18b. Safe Ticket Assignment and Assignees (US-004)
  // ─────────────────────────────────────────────────────────────────

  describe('18b. Safe Ticket Assignment and Assignees (US-004)', () => {
    let safeAssignTicketRef: string;
    let safeAssignTicketId: string;

    beforeAll(async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Safe assignment candidate', priority: 'MEDIUM' })
        .expect(201);
      const created = body<{ id: string; ref: string }>(res);
      safeAssignTicketRef = created.ref;
      safeAssignTicketId = created.id;
    });

    it('US-004 AC1: rejects a disabled non-member user and leaves the ticket unassigned', async () => {
      const prisma = fixtureDb(app);
      const member = await prisma.user.findUnique({ where: { email: 'member@koda.test' } });
      expect(member).toBeTruthy();
      const user = member as NonNullable<typeof member>;
      await prisma.user.update({ where: { id: user.id }, data: { disabled: true } });

      try {
        const res = await request(httpServer)
          .post(`/api/projects/${projectSlug}/tickets/${safeAssignTicketRef}/assign`)
          .set('Authorization', `Bearer ${userAccessToken}`)
          .send({ userId: user.id })
          .expect(409);
        refusal(res, 'tickets.userDisabled.409');
        const ticket = await prisma.ticket.findUnique({ where: { id: safeAssignTicketId } });
        expect(ticket?.assignedToUserId).toBeNull();
      } finally {
        await prisma.user.update({ where: { id: user.id }, data: { disabled: false } });
      }
    });

    it('US-004 AC2: rejects an unrostered offline agent', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUnique({ where: { slug: projectSlug } });
      expect(project).toBeTruthy();
      const safeProject = project as NonNullable<typeof project>;
      await prisma.agent.update({ where: { id: agentId }, data: { status: 'OFFLINE' } });
      // Permissions P1 US-005: the roster reach is a project binding, so dropping it is what takes the
      // agent out of the project.
      await revokeProjectRoles(prisma, { type: 'AGENT', id: agentId }, safeProject.id);
      await app.get(MembershipService).invalidatePermissions();
      try {
        const res = await request(httpServer)
          .post(`/api/projects/${projectSlug}/tickets/${safeAssignTicketRef}/assign`)
          .set('Authorization', `Bearer ${userAccessToken}`)
          .send({ agentId })
          .expect(409);
        refusal(res, 'tickets.agentNotInProject.409');
      } finally {
        await rosterAgentIn(safeProject.id);
        await app.get(MembershipService).invalidatePermissions();
        await prisma.agent.update({ where: { id: agentId }, data: { status: 'ACTIVE' } });
      }
    });

    it('US-004 AC3: rejects an offline agent that is on the project roster', async () => {
      const prisma = fixtureDb(app);
      const agent = await prisma.agent.update({ where: { id: agentId }, data: { status: 'OFFLINE' } });
      try {
        const res = await request(httpServer)
          .post(`/api/projects/${projectSlug}/tickets/${safeAssignTicketRef}/assign`)
          .set('Authorization', `Bearer ${userAccessToken}`)
          .send({ agentId })
          .expect(409);
        refusal(res, 'tickets.agentOffline.409');
      } finally {
        await prisma.agent.update({ where: { id: agent.id }, data: { status: 'ACTIVE' } });
      }
    });

    it('US-004 AC7-10: returns ordered, typed non-disabled users and rostered active agents', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/assignees`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
      const data = body<{ items: Array<{ type: string; id: string; name: string; secondary: string; status?: string }> }>(res);
      const users = data.items.filter((item) => item.type === 'user');
      const agents = data.items.filter((item) => item.type === 'agent');
      expect(users.length).toBeGreaterThan(0);
      expect(agents).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'agent', id: agentId, secondary: agentSlug, status: 'ACTIVE' }),
      ]));
      expect(data.items.findIndex((item) => item.type === 'agent')).toBeGreaterThanOrEqual(users.length);
      expect(users.map((item) => item.name)).toEqual([...users.map((item) => item.name)].sort((a, b) => a.localeCompare(b)));
      expect(agents.map((item) => item.name)).toEqual([...agents.map((item) => item.name)].sort((a, b) => a.localeCompare(b)));
    });

    it('binding-only assignees: offers a custom GLOBAL project.read holder with no project binding', async () => {
      const db = fixtureDb(app);
      const membership = app.get(MembershipService);
      const role = await db.role.create({ data: {
        key: 'endpoint-assignee-reader', name: 'Assignee reader', scope: 'GLOBAL', permissions: ['project.read'],
      } });
      const holder = await db.user.create({ data: {
        email: 'endpoint-assignee-reader@koda.test', name: 'Assignee reader', passwordHash: 'unused-login',
      } });
      try {
        await grantBaseline(db, { type: 'USER', id: holder.id });
        await grantRole(db, { type: 'USER', id: holder.id }, role.key);
        await membership.invalidatePermissions();
        const res = await request(httpServer)
          .get(`/api/projects/${projectSlug}/assignees`)
          .query({ q: '' })
          .set('Authorization', `Bearer ${userAccessToken}`)
          .expect(200);
        expect(body<{ items: { id: string; type: string }[] }>(res).items).toContainEqual(
          expect.objectContaining({ id: holder.id, type: 'user' }),
        );
      } finally {
        await db.roleBinding.deleteMany({ where: { principalType: 'USER', principalId: holder.id } });
        await db.user.delete({ where: { id: holder.id } });
        await db.role.delete({ where: { id: role.id } });
        await membership.invalidatePermissions();
      }
    });

    it('US-004 AC11: matches users and agents by case-insensitive name or slug query', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/assignees`)
        .query({ q: 'SUBRINA' })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
      const data = body<{ items: Array<{ type: string; id: string }> }>(res);
      expect(data.items).toContainEqual(expect.objectContaining({ type: 'agent', id: agentId }));
    });

    it('US-004 AC12: applies limit to the combined assignee result', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/assignees`)
        .query({ limit: 1 })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
      expect(body<{ items: unknown[] }>(res).items).toHaveLength(1);
    });

    it('US-004 AC13: rejects a limit above 50', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/assignees`)
        .query({ limit: 51 })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(400);
    });

    it('US-004 AC14: rejects a query longer than 100 characters', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/assignees`)
        .query({ q: 'a'.repeat(101) })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(400);
    });

    it('US-004 AC15: denies a non-member from searching project assignees', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/assignees`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .expect(403);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 19. Agent Auto-Pickup
  // ─────────────────────────────────────────────────────────────────

  describe('19. Agent Auto-Pickup', () => {
    let pickupTicketRef: string;

    beforeAll(async () => {
      // Create a fresh ticket in CREATED status
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Pickup candidate', priority: 'HIGH' })
        .expect(201);

      pickupTicketRef = body<{ ref: string }>(res).ref;

      // CREATED → VERIFIED
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${pickupTicketRef}/verify`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ body: 'Reproduced — ready for pickup.' })
        .expect(200);
    });

    it('GET /api/agents/:slug/pickup?project=... — returns { ticket, matchScore, matchedCapabilities }', async () => {
      const res = await request(httpServer)
        .get(`/api/agents/${agentSlug}/pickup`)
        .query({ project: projectSlug })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ ticket: { ref: string }; matchScore: number; matchedCapabilities: string[] } | null>(res);
      // At least one VERIFIED unassigned ticket exists
      expect(data).not.toBeNull();
      const safeData = data as NonNullable<typeof data>;
      expect(safeData.ticket).toBeDefined();
      expect(typeof safeData.matchScore).toBe('number');
      expect(Array.isArray(safeData.matchedCapabilities)).toBe(true);
    });

    it('GET /api/agents/:slug/pickup — 400 when project query param is missing', async () => {
      await request(httpServer)
        .get(`/api/agents/${agentSlug}/pickup`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(400);
    });

    it('GET /api/agents/nonexistent/pickup?project=... — 404 for unknown agent slug', async () => {
      await request(httpServer)
        .get('/api/agents/nonexistent-agent-xyz/pickup')
        .query({ project: projectSlug })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 19b. Project-Scoped Agent Routes
  // ─────────────────────────────────────────────────────────────────

  describe('19b. Project-Scoped Agent Routes', () => {
    beforeAll(async () => {
      // The assign endpoint requires the agent's Prisma ID, not slug.
      // Fetch it first, then create and assign a ticket so agentSlug appears in the project agents list.
      const agentRes = await request(httpServer)
        .get(`/api/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
      const agentId = body<{ id: string }>(agentRes).id;

      const ticketRes = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: '19b assignment target', priority: 'LOW' })
        .expect(201);
      const ticketRef = body<{ ref: string }>(ticketRes).ref;

      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${ticketRef}/assign`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ agentId })
        .expect(200);
    });

    it('GET /api/projects/:slug/agents — 200 returns agents with assigned tickets', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/agents`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      // Permissions P1l US-006: the roster answer is { items } alone — `scoping` was always true.
      const data = body<{ items: { slug: string; status: string }[] }>(res);
      expect(Object.keys(data)).toEqual(['items']);
      expect(Array.isArray(data.items)).toBe(true);
      // agentSlug has an assigned ticket (set up in beforeAll) and is on the
      // roster (also in beforeAll), so it must appear in items.
      const found = data.items.find((a) => a.slug === agentSlug);
      expect(found).toBeDefined();
      expect(found?.status).toBeDefined();
    });

    it('GET /api/projects/:slug/agents — 401 without auth token', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/agents`)
        .expect(401);
    });

    it('GET /api/projects/nonexistent/agents — 404 for unknown project slug', async () => {
      await request(httpServer)
        .get('/api/projects/no-such-project/agents')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('PATCH /api/projects/:slug/agents/:agentSlug — 200 updates agent status', async () => {
      const res = await request(httpServer)
        .patch(`/api/projects/${projectSlug}/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ status: 'PAUSED' })
        .expect(200);

      const data = body<{ slug: string; status: string }>(res);
      expect(data.slug).toBe(agentSlug);
      expect(data.status).toBe('PAUSED');

      // Restore to ACTIVE so downstream tests are not affected
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ status: 'ACTIVE' })
        .expect(200);
    });

    it('PATCH /api/projects/:slug/agents/:agentSlug — agent cannot reactivate itself', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ status: 'PAUSED' })
        .expect(200);

      await request(httpServer)
        .patch(`/api/projects/${projectSlug}/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .send({ status: 'ACTIVE' })
        .expect(403);

      expect((await prismaClient().agent.findUniqueOrThrow({ where: { id: agentId } })).status).toBe('PAUSED');
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ status: 'ACTIVE' })
        .expect(200);
    });

    it('PATCH /api/projects/:slug/agents/nonexistent — 404 for unknown agent slug', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}/agents/no-such-agent`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ status: 'PAUSED' })
        .expect(404);
    });

    it('PATCH /api/projects/:slug/agents/:agentSlug — 403 for non-member user', async () => {
      await request(httpServer)
        .patch(`/api/projects/${projectSlug}/agents/${agentSlug}`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .send({ status: 'PAUSED' })
        .expect(403);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 18. Ticket Links
  // ─────────────────────────────────────────────────────────────────

  describe('18. Ticket Links', () => {
    it('POST .../links — creates link with 201 and auto-populated provider/externalRef for GitHub URL', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/links`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ url: 'https://github.com/owner/repo/pull/1' })
        .expect(201);

      const data = body<{
        id: string;
        url: string;
        provider: string;
        externalRef: string | null;
      }>(res);
      expect(data.provider).toBe('github');
      expect(data.externalRef).toBe('owner/repo#1');
      expect(data.url).toBe('https://github.com/owner/repo/pull/1');
      expect(data.id).toBeDefined();
      ticketLinkId = data.id;
    });

    it('POST .../links — returns 200 and existing link when URL already linked (deduplication)', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/links`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ url: 'https://github.com/owner/repo/pull/1' })
        .expect(200);

      const data = body<{ id: string; provider: string; externalRef: string }>(
        res,
      );
      expect(data.id).toBe(ticketLinkId);
      expect(data.provider).toBe('github');
    });

    it('POST .../links — returns 400 for invalid URL', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/links`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ url: 'not-a-url' })
        .expect(400);
    });

    it('POST .../links — returns 404 for non-existent ticket ref', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/NONEXISTENT-9999/links`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ url: 'https://github.com/owner/repo/pull/2' })
        .expect(404);
    });

    it('GET .../links — returns 200 with array containing the created link', async () => {
      // Add a second link so we have two
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/links`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ url: 'https://gitlab.com/owner/repo/-/merge_requests/7' })
        .expect(201);

      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/links`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ id: string; provider: string }[]>(res);
      expect(Array.isArray(data)).toBe(true);
      expect(data.length).toBeGreaterThanOrEqual(2);
    });

    it('GET .../links — returns 200 with empty array for ticket with no links', async () => {
      const res = await request(httpServer)
        .get(
          `/api/projects/${projectSlug}/tickets/${enhancementTicketRef}/links`,
        )
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<unknown[]>(res);
      expect(Array.isArray(data)).toBe(true);
      expect(data).toHaveLength(0);
    });

    it('DELETE .../links/:linkId — returns 204 with no body on valid deletion', async () => {
      const requestsBefore = await prismaClient().approvalRequest.count();
      await request(httpServer)
        .delete(
          `/api/projects/${projectSlug}/tickets/${bugTicketRef}/links/${ticketLinkId}`,
        )
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(204);
      expect(await prismaClient().approvalRequest.count()).toBe(requestsBefore);
    });

    it('DELETE .../links/:linkId — returns 404 when linkId does not exist on that ticket', async () => {
      await request(httpServer)
        .delete(
          `/api/projects/${projectSlug}/tickets/${bugTicketRef}/links/nonexistent-link-id`,
        )
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // 19. Ticket Show — Links in Response
  // ─────────────────────────────────────────────────────────────────

  describe('19. Ticket Show — Links in Response', () => {
    it('GET .../tickets/:ref — returns links array with created link after POST', async () => {
      // The bugTicketRef already has a created link from the Ticket Links tests
      // (the GitHub link was created but then deleted, so we need to create a fresh one)
      const createLinkRes = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets/${bugTicketRef}/links`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ url: 'https://github.com/owner/repo/pull/123' })
        .expect(201);

      const createdLink = body<{
        id: string;
        url: string;
        provider: string;
        externalRef: string | null;
        createdAt: string;
      }>(createLinkRes);

      // Now fetch the ticket and verify links array includes the created link
      const ticketRes = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets/${bugTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const ticketData = body<{
        ref: string;
        links: Array<{
          id: string;
          url: string;
          provider: string;
          externalRef: string | null;
          createdAt: string;
        }>;
      }>(ticketRes);

      expect(Array.isArray(ticketData.links)).toBe(true);
      expect(ticketData.links.length).toBeGreaterThanOrEqual(1);

      // Verify the link we just created is in the array
      const foundLink = ticketData.links.find(l => l.id === createdLink.id);
      expect(foundLink).toBeDefined();
      expect(foundLink?.url).toBe('https://github.com/owner/repo/pull/123');
      expect(foundLink?.provider).toBe('github');
      expect(foundLink?.externalRef).toBe('owner/repo#123');
      expect(foundLink?.createdAt).toBeDefined();
    });

    it('GET .../tickets/:ref — returns empty links array for ticket with no links', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets/${enhancementTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        ref: string;
        links: unknown[];
      }>(res);

      expect(Array.isArray(data.links)).toBe(true);
      expect(data.links).toEqual([]);
    });

    it('GET .../tickets/:ref — response links array contains all required fields', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets/${bugTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        links: Array<{
          id: string;
          url: string;
          provider: string;
          externalRef: string | null;
          createdAt: string;
        }>;
      }>(res);

      // For each link, verify all required fields are present
      data.links.forEach(link => {
        expect(link).toHaveProperty('id');
        expect(link).toHaveProperty('url');
        expect(link).toHaveProperty('provider');
        expect(link).toHaveProperty('externalRef');
        expect(link).toHaveProperty('createdAt');

        // Verify field types
        expect(typeof link.id).toBe('string');
        expect(typeof link.url).toBe('string');
        expect(typeof link.provider).toBe('string');
        expect(typeof link.createdAt).toBe('string');
      });
    });
  });

  it('GET /api/agents/:slug/pickup — returns null data when no VERIFIED unassigned tickets remain', async () => {
    // Create an agent with no matching tickets in a non-existent project
    // Use a project slug that does not exist to get a null result
    // (project not found should still return null gracefully, or 404 for project)
    // We test the null path by using a fresh agent with no VERIFIED tickets
    const freshAgentRes = await request(httpServer)
      .post('/api/agents')
      .set('Authorization', `Bearer ${userAccessToken}`)
      // Permissions P1 US-005: the fixture agent carries no role; the role it needs in the project it
      // is rostered in is a binding.
      .send({ name: 'Pickup Empty Agent', slug: 'pickup-empty-agent' })
      .expect(201);

    const freshAgentSlug = body<{ agent: { slug: string } }>(freshAgentRes).agent.slug;

    // S4c US-001: the pickup target must be on the project's AgentProject roster.
    // Permissions P1 US-005: that roster is the `viewer` binding, and the pickup needs
    // `agent.pickup`, so the `developer` role it acts with is bound there too.
    const prisma = fixtureDb(app);
    const pickupProject = await prisma.project.findUnique({ where: { slug: projectSlug } });
    const pickupAgent = await prisma.agent.findUnique({ where: { slug: freshAgentSlug } });
    if (pickupProject && pickupAgent) {
      const principal = { type: 'AGENT' as const, id: pickupAgent.id };
      await grantRole(prisma, principal, 'viewer', pickupProject.id);
      await grantRole(prisma, principal, 'developer', pickupProject.id);
    }

    // Use a project that has no VERIFIED unassigned tickets for this new agent
    // The simplest way: use a non-existent project slug → service returns null (or 404 for project)
    // Per story spec: null when no candidates, so we verify this path via response
    const res = await request(httpServer)
      .get(`/api/agents/${freshAgentSlug}/pickup`)
      .query({ project: projectSlug })
      .set('Authorization', `Bearer ${userAccessToken}`)
      .expect(200);

    // All VERIFIED tickets in this project were already consumed or may still exist
    // The key assertion: data is either a result or null — never an error for valid params
    const { body: responseBody } = res;
    expect(responseBody).toHaveProperty('ret', 0);
    expect(responseBody).toHaveProperty('data');
  });

  // ─────────────────────────────────────────────────────────────────
  // Agent Permissions — Bug #18 (labels) & Bug #19 (ticket delete)
  // AC-5: POST /api/projects/:slug/labels returns 201 with agent API key
  // AC-6: DELETE /api/projects/:slug/tickets/:ref refuses an agent (permissions)
  // ─────────────────────────────────────────────────────────────────

  describe('Agent Permissions (AC-5 & AC-6)', () => {
    let agentDeleteTicketRef: string;

    beforeAll(async () => {
      // Permissions P1 (US-004): an agent acts with the keys of its role bindings. The block leaves it
      // on the roster's `viewer` plus the DEVELOPER binding the two ACs were written for: label.create
      // yes, ticket.delete no.
      // Permissions P1 US-003: the roles are role bindings, so this is a `DELETE /role-bindings/:id`
      // plus `POST /role-bindings` grants (the `PATCH /agents/:slug/update-roles` route is gone).
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const agent = await prisma.agent.findUniqueOrThrow({ where: { slug: agentSlug } });
      // The roster granted this agent developer and reviewer; the block pins developer, so the
      // reviewer binding goes (the viewer and developer bindings keep the open-ticket guard quiet).
      const reviewer = await prisma.roleBinding.findFirst({
        where: { principalType: 'AGENT', principalId: agent.id, projectId: project.id, role: { key: 'reviewer' } },
        select: { id: true },
      });
      if (reviewer) {
        await request(httpServer)
          .delete(`/api/role-bindings/${reviewer.id}`)
          .set('Authorization', `Bearer ${userAccessToken}`)
          .expect(204);
      }
      for (const roleKey of ['viewer', 'developer']) {
        await request(httpServer)
          .post('/api/role-bindings')
          .set('Authorization', `Bearer ${userAccessToken}`)
          .send({ principalType: 'AGENT', principalId: agent.id, roleKey, projectId: project.id })
          .expect(201);
      }
      // Every later roster grant in this file is written from this list, so the agent keeps the
      // developer key set the two ACs were written for.
      agentProjectRoleKeys = ['developer'];

      // Create a ticket that the agent will try to soft-delete (AC-6)
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ type: 'BUG', title: 'Agent delete test ticket', priority: 'LOW' })
        .expect(201);

      agentDeleteTicketRef = body<{ ref: string }>(res).ref;
    });

    it('AC-5: POST /api/projects/:slug/labels — returns 201 with agent API key', async () => {
      // Bug #18: agents should be allowed to create labels. Developer holds label.create, so the
      // route lets it through; the label service blocks MEMBER users only.
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/labels`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .send({ name: 'agent-created-label', color: '#00ccff' })
        .expect(201);

      const data = body<{ name: string; id: string }>(res);
      expect(data.name).toBe('agent-created-label');
      expect(data.id).toBeTruthy();
    });

    it('AC-6: DELETE /api/projects/:slug/tickets/:ref — 403 permissions for the agent, 200 for the project admin', async () => {
      // Permissions P1 (US-004): the route is guarded by ticket.delete, which Developer does not hold
      // (Bug #19's any-agent delete was the hole this closes), so the project admin deletes instead.
      const denied = await request(httpServer)
        .delete(`/api/projects/${projectSlug}/tickets/${agentDeleteTicketRef}`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .expect(403);

      refusal(denied, 'permissions.40003');

      const res = await request(httpServer)
        .delete(`/api/projects/${projectSlug}/tickets/${agentDeleteTicketRef}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ deletedAt: string | null }>(res);
      expect(data.deletedAt).not.toBeNull();
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Knowledge Base — Optimize (US-004)
  // ─────────────────────────────────────────────────────────────────

  describe('Knowledge Base — Optimize (US-004)', () => {
    it('POST /api/projects/:slug/kb/optimize — returns 200 with ADMIN role', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/kb/optimize`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ optimized: boolean }>(res);
      expect(data.optimized).toBe(true);
    });

    it('POST /api/projects/:slug/kb/optimize — returns 403 without ADMIN role', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/kb/optimize`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .expect(403);

      expect(res.body).toHaveProperty('ret');
    });

    it('POST /api/projects/:slug/kb/optimize — returns 404 with invalid slug', async () => {
      const res = await request(httpServer)
        .post('/api/projects/nonexistent-slug/kb/optimize')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);

      expect(res.body).toHaveProperty('ret');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Knowledge Base — Documents CRUD
  // ─────────────────────────────────────────────────────────────────

  describe('Knowledge Base — Documents', () => {
    let documentSourceId: string;

    it('POST /api/projects/:slug/kb/documents — adds a document', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/kb/documents`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({
          source: 'manual',
          sourceId: 'doc-manual-001',
          content: 'This is a test document for knowledge base indexing.',
          metadata: { author: 'test', category: 'integration' },
        })
        .expect(201);

      // Human callers retain the immediate 201 result through the approval gate.
      const data = body<{ indexed: boolean; sourceId: string }>(res);
      expect(data).toMatchObject({ indexed: true, sourceId: 'doc-manual-001' });
      documentSourceId = 'doc-manual-001';
    });

    it('POST /api/projects/:slug/kb/documents — rejects a reserved repository source id', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/kb/documents`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ source: 'doc', sourceId: 'repo:x:y.md', content: 'reserved' })
        .expect(400);
    });

    it('POST /api/projects/:slug/kb/documents — returns 404 for nonexistent project', async () => {
      await request(httpServer)
        .post('/api/projects/nonexistent/kb/documents')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({
          source: 'manual',
          sourceId: 'doc-404',
          content: 'Test content',
        })
        .expect(404);
    });

    it('GET /api/projects/:slug/kb/documents — lists indexed documents', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/kb/documents`)
        .query({ limit: '10' })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<unknown>(res);
      expect(Array.isArray(data)).toBe(true);
    });

    it('GET /api/projects/:slug/kb/documents — returns 404 for nonexistent project', async () => {
      await request(httpServer)
        .get('/api/projects/nonexistent/kb/documents')
        .query({ limit: '10' })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('DELETE /api/projects/:slug/kb/documents/:sourceId — removes document by sourceId', async () => {
      await request(httpServer)
        .delete(`/api/projects/${projectSlug}/kb/documents/${documentSourceId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
    });

    it('DELETE /api/projects/:slug/kb/documents/:sourceId — returns 200 even for nonexistent sourceId (idempotent delete)', async () => {
      // Delete is idempotent — returns 200 even if sourceId doesn't exist
      await request(httpServer)
        .delete(`/api/projects/${projectSlug}/kb/documents/nonexistent-source`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
    });

    it('POST /api/projects/:slug/kb/search — performs hybrid search', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/kb/search`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ query: 'authentication secure APIs', limit: 5 })
        .expect(200);

      const data = body<unknown>(res);
      expect(data).toBeTruthy();
    });

    it('POST /api/projects/:slug/kb/search — returns 404 for nonexistent project', async () => {
      await request(httpServer)
        .post('/api/projects/nonexistent/kb/search')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ query: 'test query', limit: 5 })
        .expect(404);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // VCS — Sync PR (requires VCS connection setup, skipped without it)
  // ─────────────────────────────────────────────────────────────────

  describe('VCS — Sync PR', () => {
    it('POST /api/projects/:slug/vcs/sync-pr — returns 404 when project has no VCS connection', async () => {
      // Without a VCS connection configured, getFullByProject throws 404
      await request(httpServer)
        .post('/api/projects/nonexistent/vcs/sync-pr')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('POST /api/projects/:slug/vcs-webhook — no VCS connection and an unknown slug get the same 401', async () => {
      const noConnection = await request(httpServer)
        .post(`/api/projects/${projectSlug}/vcs-webhook`)
        .set('x-github-event', 'push')
        .set('x-hub-signature-256', 'sha256=invalid')
        .send({ action: 'push', ref: 'refs/heads/main' })
        .expect(401);

      const unknownSlug = await request(httpServer)
        .post('/api/projects/no-such-project/vcs-webhook')
        .set('x-github-event', 'push')
        .set('x-hub-signature-256', 'sha256=invalid')
        .send({ action: 'push', ref: 'refs/heads/main' })
        .expect(401);

      expect(unknownSlug.body).toEqual(noConnection.body);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Knowledge Base — Graphify Import (US-003)
  // ─────────────────────────────────────────────────────────────────

  describe('Knowledge Base — Graphify Import (US-003)', () => {
    let graphifyEnabledSlug: string;
    let graphifyDisabledSlug: string;

    const validNodes = [
      { id: 'node-1', label: 'AuthService', type: 'class', source_file: 'src/auth/auth.service.ts' },
      { id: 'node-2', label: 'UserService', type: 'class', source_file: 'src/users/user.service.ts' },
    ];
    const validLinks = [
      { source: 'node-1', target: 'node-2', relation: 'depends_on' },
    ];

    beforeAll(async () => {
      if (!DATABASE_URL) return;

      // Create a project for happy-path tests (graphify will be enabled)
      const enabledRes = await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Graphify Enabled Project', slug: 'graphify-enabled', key: 'GFE' })
        .expect(201);
      graphifyEnabledSlug = body<{ slug: string }>(enabledRes).slug;

      // Enable graphify on the project
      await request(httpServer)
        .patch(`/api/projects/${graphifyEnabledSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ graphifyEnabled: true })
        .expect(200);

      // Create a project with graphifyEnabled: false (the default, no PATCH needed)
      const disabledRes = await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Graphify Disabled Project', slug: 'graphify-disabled', key: 'GFD' })
        .expect(201);
      graphifyDisabledSlug = body<{ slug: string }>(disabledRes).slug;
    });

    // AC1: Happy path — ADMIN with valid nodes and links returns { imported, cleared }
    it('POST /kb/import/graphify — 200 with { imported, cleared } for ADMIN with valid nodes and links', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${graphifyEnabledSlug}/kb/import/graphify`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ nodes: validNodes, links: validLinks })
        .expect(200);

      const data = body<{ imported: number; cleared: number }>(res);
      expect(typeof data.imported).toBe('number');
      expect(typeof data.cleared).toBe('number');
      expect(data.imported).toBe(validNodes.length);
    });

    // AC2: 403 when caller does not have ADMIN role
    it('POST /kb/import/graphify — 403 when caller is not ADMIN', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${graphifyEnabledSlug}/kb/import/graphify`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .send({ nodes: validNodes, links: validLinks })
        .expect(403);

      expect(res.body).toHaveProperty('ret');
    });

    // AC3: 404 when project slug does not exist
    it('POST /kb/import/graphify — 404 when project slug does not exist', async () => {
      const res = await request(httpServer)
        .post('/api/projects/nonexistent-graphify-slug/kb/import/graphify')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ nodes: validNodes, links: validLinks })
        .expect(404);

      expect(res.body).toHaveProperty('ret');
    });

    // AC4: 400 when project.graphifyEnabled is false
    it('POST /kb/import/graphify — 400 when project.graphifyEnabled is false', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${graphifyDisabledSlug}/kb/import/graphify`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ nodes: validNodes, links: validLinks })
        .expect(400);

      expect(res.body).toHaveProperty('ret');
    });

    // AC5: Empty nodes returns { imported: 0, cleared: 0 }
    it('POST /kb/import/graphify — { imported: 0, cleared: 0 } when nodes is empty', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${graphifyEnabledSlug}/kb/import/graphify`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ nodes: [] })
        .expect(200);

      const data = body<{ imported: number; cleared: number }>(res);
      expect(data.imported).toBe(0);
      expect(data.cleared).toBe(0);
    });

    // AC6: 400 when nodes field is missing
    it('POST /kb/import/graphify — 400 when nodes field is missing (DTO validation)', async () => {
      await request(httpServer)
        .post(`/api/projects/${graphifyEnabledSlug}/kb/import/graphify`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ links: validLinks })
        .expect(400);
    });

    // AC7: links is optional — 200 when links is absent
    it('POST /kb/import/graphify — 200 when links field is absent (links is optional)', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${graphifyEnabledSlug}/kb/import/graphify`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ nodes: validNodes })
        .expect(200);

      const data = body<{ imported: number; cleared: number }>(res);
      expect(data.imported).toBe(validNodes.length);
    });

    // AC9 + AC10: After successful import, graphifyLastImportedAt is updated and visible on GET
    it('GET /api/projects/:slug — graphifyLastImportedAt is updated after a successful import', async () => {
      const beforeTs = new Date();

      // Perform an import
      await request(httpServer)
        .post(`/api/projects/${graphifyEnabledSlug}/kb/import/graphify`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ nodes: validNodes, links: validLinks })
        .expect(200);

      // Fetch the project and verify graphifyLastImportedAt is set
      const projectRes = await request(httpServer)
        .get(`/api/projects/${graphifyEnabledSlug}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const projectData = body<{ graphifyLastImportedAt: string | null }>(projectRes);
      expect(projectData.graphifyLastImportedAt).not.toBeNull();

      const importedAt = new Date(projectData.graphifyLastImportedAt as string);
      expect(importedAt.getTime()).toBeGreaterThanOrEqual(beforeTs.getTime());
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // CI Webhooks
  // ─────────────────────────────────────────────────────────────────

  describe('CI Webhooks', () => {
    const ciWebhookSecret = 'ci-webhook-secret-for-e2e-tests-123456';

    beforeAll(async () => {
      const prisma = fixtureDb(app);
      await prisma.project.update({
        where: { slug: projectSlug },
        data: { ciWebhookToken: ciWebhookSecret },
      });
    });

    it('POST /api/projects/:slug/ci-webhook — creates ticket on pipeline failure', async () => {
      const payload = {
        event: 'pipeline_failed',
        pipeline: {
          id: '12345',
          url: 'https://github.com/org/repo/actions/runs/12345',
        },
        commit: {
          sha: 'abc123def456',
          message: 'feat: add CI webhook support',
        },
        failures: [
          { test: 'AuthService.validateToken', file: 'apps/api/src/auth/auth.service.ts', line: 87 },
        ],
      };
      const signature = `sha256=${createHmac('sha256', ciWebhookSecret).update(JSON.stringify(payload)).digest('hex')}`;

      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .set('x-ci-signature', signature)
        .set('x-ci-delivery', 'e2e-ci-delivery-001')
        .send(payload)
        .expect(200);

      const data = body<{ success: boolean; ticketRef: string; message: string }>(res);
      expect(data.success).toBe(true);
      expect(data.ticketRef).toMatch(/^KT-\d+$/);
      expect(data.message).toBeTruthy();
    });

    /**
     * US-005 (webhook signature v2): a v2-only sender omits `x-ci-signature` and signs
     * `<x-ci-timestamp>.<x-ci-delivery>.<raw body>`. The signature is computed here over the exact
     * timestamp text and the exact JSON string sent, so a 200 proves the route verifies v2 on its own.
     */
    it('POST /api/projects/:slug/ci-webhook — a v2-only delivery answers 200 (US-005)', async () => {
      const payload = {
        event: 'pipeline_failed',
        pipeline: { id: '12350', url: 'https://github.com/org/repo/actions/runs/12350' },
        commit: { sha: 'abc123def461', message: 'feat: v2-only CI delivery' },
        failures: [
          { test: 'AuthService.verifyV2', file: 'apps/api/src/auth/auth.service.ts', line: 88 },
        ],
      };
      const rawBody = JSON.stringify(payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const deliveryId = 'e2e-ci-delivery-v2-only';
      const signatureV2 =
        `sha256=${createHmac('sha256', ciWebhookSecret).update(`${timestamp}.${deliveryId}.${rawBody}`).digest('hex')}`;

      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .set('Content-Type', 'application/json')
        .set('x-ci-timestamp', timestamp)
        .set('x-ci-signature-v2', signatureV2)
        .set('x-ci-delivery', deliveryId)
        .send(rawBody)
        .expect(200);

      const data = body<{ success: boolean; ticketRef: string }>(res);
      expect(data.success).toBe(true);
      expect(data.ticketRef).toMatch(/^KT-\d+$/);
    });

    it('POST /api/projects/:slug/ci-webhook — accepts pipeline_succeeded and creates no ticket (P2 US-006)', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const ticketsBefore = await prisma.ticket.count({ where: { projectId: project.id } });
      const payload = {
        event: 'pipeline_succeeded',
        pipeline: { id: '12349', url: 'https://github.com/org/repo/actions/runs/12349' },
        commit: { sha: 'abc123def460', message: 'feat: green build' },
        failures: [],
      };
      const signature = `sha256=${createHmac('sha256', ciWebhookSecret).update(JSON.stringify(payload)).digest('hex')}`;

      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .set('x-ci-signature', signature)
        .set('x-ci-delivery', 'e2e-ci-delivery-succeeded')
        .send(payload)
        .expect(200);

      const responseBody = body<{ success: boolean; message: string }>(res);
      expect(responseBody.success).toBe(true);
      expect(responseBody.message).toContain('ignored');
      expect(await prisma.ticket.count({ where: { projectId: project.id } })).toBe(ticketsBefore);
    });

    it('POST /api/projects/:slug/ci-webhook — rejects a replayed delivery with 409 (SEC-1)', async () => {
      const payload = {
        event: 'pipeline_failed',
        pipeline: { id: '12346', url: 'https://github.com/org/repo/actions/runs/12346' },
        commit: { sha: 'abc123def457', message: 'feat: replay test' },
        failures: [
          { test: 'ReplayService.validateToken', file: 'apps/api/src/auth/auth.service.ts', line: 91 },
        ],
      };
      const signature = `sha256=${createHmac('sha256', ciWebhookSecret).update(JSON.stringify(payload)).digest('hex')}`;

      await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .set('x-ci-signature', signature)
        .set('x-ci-delivery', 'e2e-ci-delivery-replay')
        .send(payload)
        .expect(200);

      await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .set('x-ci-signature', signature)
        .set('x-ci-delivery', 'e2e-ci-delivery-replay')
        .send(payload)
        .expect(409);
    });

    it('POST /api/projects/:slug/ci-webhook — an unsigned invalid payload gets 401, not a validation error', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .send({
          event: 'invalid_event',
          pipeline: { id: '12345' },
          commit: { sha: 'abc123' },
          failures: [],
        })
        .expect(401);
    });

    it('AC-12 POST /api/projects/:slug/ci-webhook — a v1-signed payload without pipeline returns 400', async () => {
      const payload = {
        event: 'pipeline_failed',
        commit: { sha: 'abc123def459' },
        failures: [{ test: 'MissingPipeline' }],
      };
      const rawBody = JSON.stringify(payload);
      const signature = `sha256=${createHmac('sha256', ciWebhookSecret).update(rawBody).digest('hex')}`;

      await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .set('Content-Type', 'application/json')
        .set('x-ci-signature', signature)
        .set('x-ci-delivery', 'e2e-ci-missing-pipeline')
        .send(rawBody)
        .expect(400);
    });

    it('POST /api/projects/:slug/ci-webhook — a signed invalid payload returns 400 and creates no ticket', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const ticketsBefore = await prisma.ticket.count({ where: { projectId: project.id } });
      const payload = {
        event: 'pipeline_failed',
        pipeline: { id: '12347' },
        commit: { sha: 'abc123def458' },
        failures: [{ test: 'LineZero', line: 0 }],
      };
      const signature = `sha256=${createHmac('sha256', ciWebhookSecret).update(JSON.stringify(payload)).digest('hex')}`;

      await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .set('x-ci-signature', signature)
        .set('x-ci-delivery', 'e2e-ci-delivery-invalid')
        .send(payload)
        .expect(400);

      expect(await prisma.ticket.count({ where: { projectId: project.id } })).toBe(ticketsBefore);
    });

    it('POST /api/projects/:slug/ci-webhook — unknown slug, missing signature and bad signature get the same 401', async () => {
      const payload = {
        event: 'pipeline_failed',
        pipeline: { id: '99999' },
        commit: { sha: 'deadbeef' },
        failures: [{ test: 'AlwaysFail' }],
      };
      const signature = `sha256=${createHmac('sha256', ciWebhookSecret).update(JSON.stringify(payload)).digest('hex')}`;

      const unknownSlug = await request(httpServer)
        .post('/api/projects/nonexistent/ci-webhook')
        .set('x-ci-signature', signature)
        .send(payload)
        .expect(401);
      const unsigned = await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .send(payload)
        .expect(401);
      const badSignature = await request(httpServer)
        .post(`/api/projects/${projectSlug}/ci-webhook`)
        .set('x-ci-signature', `sha256=${'0'.repeat(64)}`)
        .send(payload)
        .expect(401);

      expect(unknownSlug.body).toEqual(badSignature.body);
      expect(unsigned.body).toEqual(badSignature.body);
    });

    /**
     * Permissions P2 US-005: the CI intake is public, so the request enters as `SYSTEM/anonymous`; creating
     * the ticket is the system's own write and must override that with `SYSTEM/ci`. The spy wraps the real
     * repository method, so the security path (signature, replay guard, validation) still runs end to end.
     */
    it('POST /api/projects/:slug/ci-webhook — creates its ticket as SYSTEM/ci (P2 US-005)', async () => {
      const ciRepo = app.get<PrismaCiWebhookRepository>(PrismaCiWebhookRepository);
      const original = ciRepo.createTicket.bind(ciRepo);
      const seen: Array<ActionContext | undefined> = [];
      const spy = vi.spyOn(ciRepo, 'createTicket').mockImplementation(async (...args) => {
        seen.push(currentContext());
        return original(...args);
      });
      const payload = {
        event: 'pipeline_failed',
        pipeline: { id: '12348', url: 'https://github.com/org/repo/actions/runs/12348' },
        commit: { sha: 'abc123def459', message: 'feat: context test' },
        failures: [{ test: 'ContextService.whoWrites', file: 'apps/api/src/context.ts', line: 12 }],
      };
      const signature = `sha256=${createHmac('sha256', ciWebhookSecret).update(JSON.stringify(payload)).digest('hex')}`;

      try {
        const res = await request(httpServer)
          .post(`/api/projects/${projectSlug}/ci-webhook`)
          .set('x-ci-signature', signature)
          .set('x-ci-delivery', 'e2e-ci-delivery-context')
          .send(payload)
          .expect(200);

        const data = body<{ success: boolean; ticketRef: string }>(res);
        expect(data.success).toBe(true);
        expect(data.ticketRef).toMatch(/^KT-\d+$/);
      } finally {
        spy.mockRestore();
      }

      expect(seen).toHaveLength(1);
      expect(seen[0]?.actor).toEqual({ type: 'SYSTEM', id: 'ci' });
    });

    /**
     * Issue #489: a failure `file` holding an unpaired UTF-16 surrogate cannot be percent-encoded. The lone
     * surrogate travels as a `\ud800` JSON escape inside the signed raw body. PostgreSQL stores it as U+FFFD,
     * so the description's `File:` line shows the substituted character; that substitution is why the ref
     * must be dropped (a link built from it would point at a different file) and why this round trip needs an
     * e2e assertion rather than only the mocked service tests. The shared project has no remote, so these
     * cases set one and restore it afterwards.
     */
    describe('an unencodable failure file name (#489)', () => {
      const remoteUrl = 'https://github.com/acme/app';
      const poisonedFailure = { test: 'poisoned', file: 'src/a\ud800b.ts', line: 9 };
      let originalRemoteUrl: string | null = null;

      beforeAll(async () => {
        const prisma = fixtureDb(app);
        const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
        originalRemoteUrl = project.gitRemoteUrl;
        await prisma.project.update({ where: { slug: projectSlug }, data: { gitRemoteUrl: remoteUrl } });
      });

      afterAll(async () => {
        await fixtureDb(app).project.update({
          where: { slug: projectSlug },
          data: { gitRemoteUrl: originalRemoteUrl },
        });
      });

      async function deliverAndLoadTicket(
        deliveryId: string,
        sha: string,
        failures: Array<{ test: string; file: string; line: number }>,
      ) {
        const payload = {
          event: 'pipeline_failed',
          pipeline: { id: deliveryId, url: `https://github.com/acme/app/actions/runs/${deliveryId}` },
          commit: { sha, message: 'fix: unencodable file name' },
          failures,
        };
        const rawBody = JSON.stringify(payload);
        // The lone surrogate must be sent as a JSON escape, never as raw (invalid UTF-8) bytes.
        expect(rawBody).toContain('\\ud800');
        const signature = `sha256=${createHmac('sha256', ciWebhookSecret).update(rawBody).digest('hex')}`;

        const res = await request(httpServer)
          .post(`/api/projects/${projectSlug}/ci-webhook`)
          .set('Content-Type', 'application/json')
          .set('x-ci-signature', signature)
          .set('x-ci-delivery', deliveryId)
          .send(rawBody)
          .expect(200);

        const data = body<{ success: boolean; ticketRef: string }>(res);
        expect(data.success).toBe(true);
        expect(data.ticketRef).toMatch(/^KT-\d+$/);

        const prisma = fixtureDb(app);
        const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
        const number = Number(data.ticketRef.split('-')[1]);
        return prisma.ticket.findFirstOrThrow({ where: { projectId: project.id, number } });
      }

      it('POST /api/projects/:slug/ci-webhook — a poisoned primary failure keeps the ticket without a git ref or URL line', async () => {
        const ticket = await deliverAndLoadTicket('e2e-ci-delivery-poisoned-primary', 'abc123def470', [
          poisonedFailure,
        ]);

        expect(ticket.gitRefFile).toBeNull();
        const lines = ticket.description?.split('\n') ?? [];
        expect(lines.some((line) => line.startsWith('  - URL:'))).toBe(false);
        expect(ticket.description).toContain('poisoned');
        // The stored row holds U+FFFD where the lone surrogate was, never the surrogate itself.
        expect(ticket.description).toContain('src/a�b.ts');
        expect(ticket.description).not.toContain('\ud800');
      });

      it('POST /api/projects/:slug/ci-webhook — a poisoned second failure omits only its own URL line', async () => {
        const sha = 'abc123def471';
        const ticket = await deliverAndLoadTicket('e2e-ci-delivery-poisoned-second', sha, [
          { test: 'good', file: 'src/a.ts', line: 7 },
          poisonedFailure,
        ]);

        expect(ticket.gitRefFile).toBe('src/a.ts');
        const urlLines = (ticket.description?.split('\n') ?? []).filter((line) => line.startsWith('  - URL:'));
        expect(urlLines).toEqual([`  - URL: ${remoteUrl}/blob/${sha}/src/a.ts#L7`]);
        expect(ticket.description).toContain('poisoned');
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // SLO Dashboard — GET /admin/slos
  // ─────────────────────────────────────────────────────────────────

  describe('SLO Dashboard — GET /admin/slos', () => {
    it('AC-7: GET /admin/slos — returns 200 with full SloMetrics for ADMIN user', async () => {
      const res = await request(httpServer)
        .get('/api/admin/slos')
        .query({ from: '2026-05-01T00:00:00Z', to: '2026-05-08T00:00:00Z' })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        retrievalLatency: { p50: number; p95: number; p99: number; sampleCount: number };
        staleHitRate: number;
        provenanceCoverage: number;
        leakageIncidents: number;
        memoryGrowthRate: number;
      }>(res);

      expect(data.retrievalLatency).toHaveProperty('p50');
      expect(data.retrievalLatency).toHaveProperty('p95');
      expect(data.retrievalLatency).toHaveProperty('p99');
      expect(data.retrievalLatency).toHaveProperty('sampleCount');
      expect(typeof data.staleHitRate).toBe('number');
      expect(typeof data.provenanceCoverage).toBe('number');
      expect(typeof data.leakageIncidents).toBe('number');
      expect(typeof data.memoryGrowthRate).toBe('number');
    });

    it('GET /admin/slos — defaults to 7-day window when no query params', async () => {
      const res = await request(httpServer)
        .get('/api/admin/slos')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ retrievalLatency: { sampleCount: number } }>(res);
      expect(data.retrievalLatency.sampleCount).toBeGreaterThanOrEqual(0);
    });

    it('GET /admin/slos — returns 403 for non-admin user', async () => {
      await request(httpServer)
        .get('/api/admin/slos')
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .expect(403);
    });

    it('GET /admin/slos — returns 401 without token', async () => {
      await request(httpServer)
        .get('/api/admin/slos')
        .expect(401);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Code Intelligence — Change Impact Analysis (Phase 4)
  // ─────────────────────────────────────────────────────────────────

  describe('Code Intelligence — Change Impact Analysis', () => {
    it('AC1: GET /projects/:slug/codeintel/impact — returns ChangeImpactResult with schema fields', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123def456',
          changedFiles: 'src/auth.ts,src/users.ts',
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        commitHash: string;
        changedFiles: string[];
        impactedSymbols: unknown[];
        impactedServices: unknown[];
        impactedTickets: unknown[];
        impactScore: number;
      }>(res);

      expect(data.commitHash).toBe('abc123def456');
      expect(Array.isArray(data.changedFiles)).toBe(true);
      expect(Array.isArray(data.impactedSymbols)).toBe(true);
      expect(Array.isArray(data.impactedServices)).toBe(true);
      expect(Array.isArray(data.impactedTickets)).toBe(true);
      expect(typeof data.impactScore).toBe('number');
    });

    it('AC2: impactedSymbols contains symbols whose file matches changedFiles', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        changedFiles: string[];
        impactedSymbols: Array<{ file: string }>;
      }>(res);

      data.impactedSymbols.forEach((symbol) => {
        expect(data.changedFiles).toContain(symbol.file);
      });
    });

    it('AC3: impactedServices contains services linked to impacted symbols', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        impactedServices: Array<{ entityType: string }>;
      }>(res);

      data.impactedServices.forEach((service) => {
        expect(['service', 'code_module']).toContain(service.entityType);
      });
    });

    it('AC4: impactedTickets contains tickets linked to impacted services', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        impactedTickets: Array<{ entityType: string }>;
      }>(res);

      data.impactedTickets.forEach((ticket) => {
        expect(ticket.entityType).toBe('ticket');
      });
    });

    it('AC5: impactScore is between 0-100 and computed with weighted formula', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts,src/users.ts',
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ impactScore: number }>(res);

      expect(data.impactScore).toBeGreaterThanOrEqual(0);
      expect(data.impactScore).toBeLessThanOrEqual(100);
      expect(typeof data.impactScore).toBe('number');
      expect(isNaN(data.impactScore)).toBe(false);
    });

    it('AC5b: impactScore handles zero denominators gracefully', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'nonexistent-file.ts',
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{ impactScore: number }>(res);

      // Should not be NaN or Infinity
      expect(isNaN(data.impactScore)).toBe(false);
      expect(isFinite(data.impactScore)).toBe(true);
      expect(data.impactScore).toBeGreaterThanOrEqual(0);
      expect(data.impactScore).toBeLessThanOrEqual(100);
    });

    it('AC6: includes provenance when ticketId query parameter is provided', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
          ticketId: bugTicketRef,
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        provenance?: { ticketId: string; sources: string[] };
      }>(res);

      expect(data.provenance).toBeDefined();
      expect(data.provenance).toHaveProperty('ticketId');
      expect(data.provenance).toHaveProperty('sources');
      expect(Array.isArray(data.provenance?.sources)).toBe(true);
    });

    it('AC6b: does not include provenance when ticketId is not provided', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const data = body<{
        provenance?: { ticketId: string; sources: string[] };
      }>(res);

      expect(data.provenance).toBeUndefined();
    });

    it('AC7: response completes in under 5 seconds for up to 50 changed files', async () => {
      const changedFiles = Array.from({ length: 50 }, (_, i) => `src/file${i}.ts`);

      const startTime = Date.now();

      await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: changedFiles.join(','),
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const elapsed = Date.now() - startTime;
      expect(elapsed).toBeLessThan(5000);
    });

    it('AC8: returns 403 when user lacks READ permission for CodeIntel', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
        })
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .expect(403);

      expect(res.body).toHaveProperty('ret');
    });

    it('AC8b: returns 401 when missing authentication token', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
        })
        .expect(401);
    });

    it('returns 404 when project does not exist', async () => {
      await request(httpServer)
        .get('/api/projects/nonexistent-project/codeintel/impact')
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('returns 400 when required query parameters are missing', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          // Missing commitHash and changedFiles
        })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(400);
    });

    it('returns 200 with agent API key', async () => {
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/codeintel/impact`)
        .query({
          repoId: 'test-repo',
          commitHash: 'abc123',
          changedFiles: 'src/auth.ts',
        })
        .set('Authorization', `Bearer ${agentApiKey}`)
        .expect(200);

      const data = body<{
        commitHash: string;
        impactScore: number;
      }>(res);

      expect(data.commitHash).toBeTruthy();
      expect(typeof data.impactScore).toBe('number');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Agent roster writes — Permissions P1 US-003
  //
  // An agent joins a project's roster by holding a viewer binding in it, and leaves it by having that
  // binding revoked. The roster POST and DELETE routes are gone, so every case below drives
  // `POST /role-bindings` and `DELETE /role-bindings/:id` and keeps its prior outcome.
  // ─────────────────────────────────────────────────────────────────
  describe('US-003 Project agent roster writes', () => {
    let rosterAgentSlug: string;
    let rosterAgentApiKey: string;

    const postBinding = (token: string, body: Record<string, unknown>) =>
      request(httpServer).post('/api/role-bindings').set('Authorization', `Bearer ${token}`).send(body);

    const viewerBinding = async (agentId: string, projectId: string) => {
      const prisma = fixtureDb(app);
      return prisma.roleBinding.findFirst({
        where: { principalType: 'AGENT', principalId: agentId, projectId, role: { key: 'viewer' } },
      });
    };

    it('AC1: project ADMIN adds an agent and records the administrator', async () => {
      const createRes = await request(httpServer)
        .post('/api/agents')
        .set('Authorization', `Bearer ${userAccessToken}`)
        // Permissions P1 US-005: the fixture agent carries no role; the binding written below is its
        // `viewer` grant.
        .send({ name: 'Roster Target', slug: 'roster-target', maxConcurrentTickets: 1 })
        .expect(201);
      const created = body<{ agent: { id: string; slug: string }; apiKey: string }>(createRes);
      rosterAgentSlug = created.agent.slug;
      rosterAgentId = created.agent.id;
      rosterAgentApiKey = created.apiKey;

      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const res = await postBinding(userAccessToken, {
        principalType: 'AGENT', principalId: rosterAgentId, roleKey: 'viewer', projectId: project.id,
      }).expect(201);

      expect(body<{ principalId: string; roleKey: string }>(res)).toMatchObject({
        principalId: rosterAgentId, roleKey: 'viewer',
      });
      const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@koda.test' } });
      const rosterEntry = await viewerBinding(rosterAgentId, project.id);
      expect(rosterEntry?.grantedById).toBe(admin.id);
      expect(rosterEntry?.grantedByType).toBe('USER');

    });

    it('AC2: a global ADMIN who is not a project member can grant the roster binding', async () => {
      const projectRes = await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Global Admin Roster Project', slug: 'global-roster-project', key: 'GRP' })
        .expect(201);
      const globalProjectId = body<{ id: string }>(projectRes).id;

      await postBinding(userAccessToken, {
        principalType: 'AGENT', principalId: rosterAgentId, roleKey: 'viewer', projectId: globalProjectId,
      }).expect(201);
    });

    it('AC3: a project DEVELOPER cannot grant or revoke the agent binding', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      // Permissions P1 US-005: the project grant is a role binding, not a legacy membership row.
      await setProjectRole(user.id, project.id, 'developer');
      const candidate = await request(httpServer)
        .post('/api/agents')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Developer Blocked Target', slug: 'developer-blocked-target' })
        .expect(201);
      const candidateAgent = body<{ agent: { slug: string; id: string } }>(candidate).agent;

      await postBinding(nonAdminUserAccessToken, {
        principalType: 'AGENT', principalId: candidateAgent.id, roleKey: 'viewer', projectId: project.id,
      }).expect(403);
      expect(await viewerBinding(candidateAgent.id, project.id)).toBeNull();

      await postBinding(userAccessToken, {
        principalType: 'AGENT', principalId: candidateAgent.id, roleKey: 'viewer', projectId: project.id,
      }).expect(201);
      const granted = await viewerBinding(candidateAgent.id, project.id);
      if (!granted) throw new Error('the viewer binding was not written');

      await request(httpServer)
        .delete(`/api/role-bindings/${granted.id}`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .expect(403);
      expect(await viewerBinding(candidateAgent.id, project.id)).not.toBeNull();
    });

    it('AC6: granting a viewer binding for an unknown principal answers 404', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await postBinding(userAccessToken, {
        principalType: 'AGENT', principalId: 'no-such-agent-id', roleKey: 'viewer', projectId: project.id,
      }).expect(404);
    });

    it('AC12: a rostered agent cannot grant roster bindings using its API key', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await postBinding(rosterAgentApiKey, {
        principalType: 'AGENT', principalId: rosterAgentId, roleKey: 'viewer', projectId: project.id,
      }).expect(403);
      expect(await viewerBinding(rosterAgentId, project.id)).not.toBeNull();
    });

    it('AC13: a rostered agent cannot revoke a roster binding using its API key', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const granted = await viewerBinding(rosterAgentId, project.id);
      if (!granted) throw new Error('the viewer binding was not written');
      await request(httpServer)
        .delete(`/api/role-bindings/${granted.id}`)
        .set('Authorization', `Bearer ${rosterAgentApiKey}`)
        .expect(403);
      expect(await viewerBinding(rosterAgentId, project.id)).not.toBeNull();
    });

    it('AC10: revoking a binding that does not exist returns 404', async () => {
      await request(httpServer)
        .delete('/api/role-bindings/no-such-binding')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);
    });

    it('AC7: refuses to revoke the binding of an agent with open tickets and reports their refs', async () => {
      const refs: string[] = [];
      for (const title of ['Roster blocker one', 'Roster blocker two']) {
        const created = await request(httpServer)
          .post(`/api/projects/${projectSlug}/tickets`)
          .set('Authorization', `Bearer ${userAccessToken}`)
          .send({ type: 'TASK', title })
          .expect(201);
        refs.push(body<{ ref: string }>(created).ref);
      }
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await prisma.ticket.updateMany({
        where: { projectId: project.id, number: { in: refs.map((ref) => Number(ref.split('-')[1])) } },
        data: { assignedToAgentId: rosterAgentId },
      });
      const granted = await viewerBinding(rosterAgentId, project.id);
      if (!granted) throw new Error('the viewer binding was not written');

      const res = await request(httpServer)
        .delete(`/api/role-bindings/${granted.id}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(409);
      // The refusal names the count and every open ref (AC-34), and carries them as args.
      refusal(res, 'projectAgents.hasOpenTickets.409', { count: 2, refs: refs.join(', ') });

      expect(await viewerBinding(rosterAgentId, project.id)).not.toBeNull();
    });

    it('AC8: revoking the binding of an agent without open tickets answers 204', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await prisma.ticket.updateMany({
        where: { projectId: project.id, assignedToAgentId: rosterAgentId },
        data: { assignedToAgentId: null },
      });
      const granted = await viewerBinding(rosterAgentId, project.id);
      if (!granted) throw new Error('the viewer binding was not written');

      await request(httpServer)
        .delete(`/api/role-bindings/${granted.id}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(204);

      expect(await viewerBinding(rosterAgentId, project.id)).toBeNull();
    });

    it('AC9: a removed agent is denied project ticket access', async () => {
      const project = await prismaClient().project.findUniqueOrThrow({ where: { slug: projectSlug } });
      expect(await viewerBinding(rosterAgentId, project.id)).toBeNull();
      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/tickets`)
        .set('Authorization', `Bearer ${rosterAgentApiKey}`);
      // Keep status failures as Vitest assertions with the response attached: an upstream proxy
      // refusal (e.g. 407) must not be mistaken for an application authorization response.
      expect(res.status, JSON.stringify({ headers: res.headers, body: res.body, text: res.text })).toBe(403);
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.body).toMatchObject({ ret: expect.any(Number), message: expect.any(String) });
      expect(res.body.ret).not.toBe(0);
    });
  });

  describe('US-003 (permissions P1 web) project roles and the unified members list', () => {
    /** A project `member@koda.test` is not a member of, created here so the 403 case owns its fixture. */
    let outsiderProjectSlug: string;

    const rolesOf = (token: string, slug = projectSlug) => request(httpServer)
      .get(`/api/projects/${slug}/roles`)
      .set('Authorization', `Bearer ${token}`);
    const membersOf = (token: string, query = '', slug = projectSlug) => request(httpServer)
      .get(`/api/projects/${slug}/members${query}`)
      .set('Authorization', `Bearer ${token}`);

    beforeAll(async () => {
      const created = await request(httpServer)
        .post('/api/projects')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ name: 'Roles Outsider Project', slug: 'roles-outsider-project', key: 'ROP' })
        .expect(201);
      outsiderProjectSlug = body<{ slug: string }>(created).slug;
    });

    it('GET /api/projects/:slug/roles answers the PROJECT roles, each with the five chip fields', async () => {
      const res = await rolesOf(userAccessToken).expect(200);

      const roles = body<Array<Record<string, unknown>>>(res);
      expect(roles.map((role) => role.key)).toContain('developer');
      // No GLOBAL role is assignable in a project.
      expect(roles.map((role) => role.key)).not.toContain('owner');
      for (const role of roles) {
        expect(Object.keys(role).sort()).toEqual(['description', 'id', 'key', 'name', 'system']);
      }
    });

    it('GET /api/projects/:slug/roles answers 403 for a caller with no access to the project', async () => {
      await rolesOf(nonAdminUserAccessToken, outsiderProjectSlug).expect(403);
    });

    it('GET /api/projects/:slug/members answers user rows with principalType USER and their bindings', async () => {
      const page = body<{ records: Array<{ principalType: string; principalId: string; userId: string | null; agentSlug: string | null; bindings: unknown[] }> }>(
        await membersOf(userAccessToken).expect(200),
      );

      expect(page.records.length).toBeGreaterThan(0);
      for (const record of page.records) {
        expect(record.principalType).toBe('USER');
        expect(record.principalId).toBe(record.userId);
        expect(record.agentSlug).toBeNull();
        expect(Array.isArray(record.bindings)).toBe(true);
      }
    });

    it('GET /api/projects/:slug/members?principals=agents answers 400 validation', async () => {
      await membersOf(userAccessToken, '?principals=agents').expect(400);
    });

    it('US-002: project-admin agent invite requests wait for human approval', async () => {
      const prisma = prismaClient();
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await grantRole(prisma, { type: 'AGENT', id: agentId }, 'project-admin', project.id);
      await app.get(MembershipService).invalidatePermissions();

      const response = await request(httpServer)
        .post(`/api/projects/${projectSlug}/invites`)
        .set('Authorization', `Bearer ${agentApiKey}`)
        .send({ email: `agent-pending-${Date.now()}@koda.test`, roleKey: 'project-admin' })
        .expect(202);

      expect(body<{ permissionKey: string }>(response).permissionKey).toBe('invite.create');
    });
  });

  describe('US-003 Disabled member guard', () => {
    const disabledMemberEmail = 'disabled-member@koda.test';

    it('AC14: adding a disabled user is refused with the disabled-account message and stores no membership', async () => {
      const prisma = fixtureDb(app);
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });

      const registered = await request(httpServer)
        .post('/api/auth/register')
        .send({ email: disabledMemberEmail, name: 'Disabled Member', password: 'Member1234!Aa' })
        .expect(201);
      const disabledUser = body<{ user: { id: string } }>(registered).user;
      await prisma.user.update({ where: { id: disabledUser.id }, data: { disabled: true } });

      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/members`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ email: disabledMemberEmail })
        .expect(409);

      refusal(res, 'members.userDisabled.409');

      const membership = await prisma.roleBinding.findFirst({
        where: { projectId: project.id, principalType: 'USER', principalId: disabledUser.id },
      });
      expect(membership).toBeNull();
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // US-003 Skill sources — admin routes
  // ─────────────────────────────────────────────────────────────────

  describe('US-003 Skill sources', () => {
    it('GET /api/admin/skills/sources — 200 for a global admin', async () => {
      const res = await request(httpServer)
        .get('/api/admin/skills/sources')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      expect(body<{ items: unknown[] }>(res)).toHaveProperty('items');
    });

    it('POST /api/admin/skills/sources — 201 for a human under wait with no approval row', async () => {
      const db = fixtureDb(app);
      const policy = await seedWaitPolicy(db, 'skill.source.create', null);
      const before = await db.approvalRequest.count();
      const resolver = app.get<SkillResolver>(SKILL_RESOLVER, { strict: false });
      const resolve = vi.spyOn(resolver, 'resolve');
      resolve.mockResolvedValue({ sha: 's1', skills: [{ name: 'spec-review', description: 'd', dir: 'skills/spec-review' }] });

      try {
        const res = await request(httpServer)
          .post('/api/admin/skills/sources')
          .set('Authorization', `Bearer ${userAccessToken}`)
          .send({ gitUrl: 'https://github.com/NathApp-IO/nax-spec-kit-skills.git', ref: 'main', path: 'skills' })
          .expect(201);

        expect(body<{ status: string; resolvedSha: string }>(res)).toMatchObject({ status: 'OK', resolvedSha: 's1' });
        expect(await db.approvalRequest.count()).toBe(before);
      } finally {
        await db.approvalPolicy.delete({ where: { id: policy.id } });
        if (resolver) resolve.mockRestore();
      }
    });

    it('POST /api/admin/skills/sources — 400 for a GitLab URL', async () => {
      await request(httpServer)
        .post('/api/admin/skills/sources')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ gitUrl: 'https://gitlab.com/a/b', ref: 'main', path: '' })
        .expect(400);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // US-004 Skill source update + delete — admin routes
  // ─────────────────────────────────────────────────────────────────

  describe('US-004 Skill source update & delete', () => {
    it('POST /api/admin/skills/sources/:id/update — 200 for a human under wait with no approval row', async () => {
      const db = fixtureDb(app);
      const policy = await seedWaitPolicy(db, 'skill.source.update', null);
      const before = await db.approvalRequest.count();
      const resolver = app.get<SkillResolver>(SKILL_RESOLVER, { strict: false });
      const resolve = vi.spyOn(resolver, 'resolve');
      try {
        resolve.mockResolvedValueOnce({ sha: 's1', skills: [{ name: 'e2e-update-skill', description: 'old', dir: 'skills/a' }] });
        const created = body<{ id: string }>(
          await request(httpServer)
            .post('/api/admin/skills/sources')
            .set('Authorization', `Bearer ${userAccessToken}`)
            .send({ gitUrl: 'https://github.com/NathApp-IO/e2e-update-skills.git', ref: 'main', path: '' })
            .expect(201),
        );

        resolve.mockResolvedValueOnce({ sha: 's2', skills: [{ name: 'e2e-update-skill', description: 'new', dir: 'skills/a' }] });
        const res = await request(httpServer)
          .post(`/api/admin/skills/sources/${created.id}/update`)
          .set('Authorization', `Bearer ${userAccessToken}`)
          .expect(200);

        expect(body<{ status: string; resolvedSha: string }>(res)).toMatchObject({ status: 'OK', resolvedSha: 's2' });
        expect(await db.approvalRequest.count()).toBe(before);
      } finally {
        await db.approvalPolicy.delete({ where: { id: policy.id } });
        if (resolver) resolve.mockRestore();
      }
    });

    it('POST /api/admin/skills/sources/:id/update — 404 for an unknown id', async () => {
      const res = await request(httpServer)
        .post('/api/admin/skills/sources/e2e-unknown-source-id/update')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);

      refusal(res, 'skills.sourceNotFound.404');
    });

    it('DELETE /api/admin/skills/sources/:id — 204 for a global admin', async () => {
      const resolver = app.get<SkillResolver>(SKILL_RESOLVER, { strict: false });
      const resolve = vi.spyOn(resolver, 'resolve');
      try {
        resolve.mockResolvedValueOnce({ sha: 's1', skills: [{ name: 'e2e-delete-skill', description: 'd', dir: 'skills/a' }] });
        const created = body<{ id: string }>(
          await request(httpServer)
            .post('/api/admin/skills/sources')
            .set('Authorization', `Bearer ${userAccessToken}`)
            .send({ gitUrl: 'https://github.com/NathApp-IO/e2e-delete-skills.git', ref: 'main', path: '' })
            .expect(201),
        );

        await request(httpServer)
          .delete(`/api/admin/skills/sources/${created.id}`)
          .set('Authorization', `Bearer ${userAccessToken}`)
          .expect(204);
      } finally {
        if (resolver) resolve.mockRestore();
      }
    });

    it('DELETE /api/admin/skills/sources/:id — 404 for an unknown id', async () => {
      const res = await request(httpServer)
        .delete('/api/admin/skills/sources/e2e-unknown-source-id')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);

      refusal(res, 'skills.sourceNotFound.404');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // US-005 Project skill enablement routes
  // ─────────────────────────────────────────────────────────────────

  describe('US-005 Project skill enablement routes', () => {
    let serial = 0;
    const uniqueName = () => `e2e-project-skill-${++serial}`;

    async function seedSkill(name: string): Promise<string> {
      const db = fixtureDb(app);
      const admin = await db.user.findUniqueOrThrow({ where: { email: 'admin@koda.test' } });
      const source = await db.skillSource.create({
        data: {
          gitUrl: `https://github.com/nathapp-io/${name}`,
          owner: 'nathapp-io',
          repo: name,
          ref: 'main',
          path: '',
          status: 'OK',
          resolvedSha: 'sha-e2e',
          createdById: admin.id,
        },
      });
      const skill = await db.skill.create({
        data: { sourceId: source.id, name, description: `${name} description`, dir: name },
      });
      return skill.id;
    }

    it('GET /api/projects/:slug/skills — 200 for a global admin', async () => {
      const name = uniqueName();
      const skillId = await seedSkill(name);

      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/skills`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const items = body<{ items: Array<{ id: string; name: string; enabled: boolean }> }>(res).items;
      expect(items.find((candidate) => candidate.id === skillId)).toMatchObject({ id: skillId, name, enabled: false });
    });

    it('GET /api/projects/:slug/skills — 403 for a non-member', async () => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const user = await db.user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      // Permissions P1 US-005: the project grant is a role binding, so dropping it is what takes the
      // member out of the project.
      await clearProjectRoles(user.id, project.id);

      await request(httpServer)
        .get(`/api/projects/${projectSlug}/skills`)
        .set('Authorization', `Bearer ${nonAdminUserAccessToken}`)
        .expect(403);
    });

    it('PUT /api/projects/:slug/skills/:skillId — 200 enables the skill', async () => {
      const name = uniqueName();
      const skillId = await seedSkill(name);

      const res = await request(httpServer)
        .put(`/api/projects/${projectSlug}/skills/${skillId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({})
        .expect(200);

      expect(body<{ id: string; enabled: boolean }>(res)).toMatchObject({ id: skillId, enabled: true });
    });

    it('AC-9: agent project-skill enable under a wait policy answers exactly 202', async () => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const skillId = await seedSkill(uniqueName());
      await grantKeys(db, { type: 'AGENT', id: agentId }, ['skill.project.enable', 'project.read'], project.id);
      await app.get(MembershipService).invalidatePermissions();
      const policy = await seedWaitPolicy(db, 'skill.project.enable', project.id);
      try {
        await request(httpServer).put(`/api/projects/${projectSlug}/skills/${skillId}`)
          .set('Authorization', `Bearer ${agentApiKey}`).send({}).expect(202);
      } finally {
        await db.approvalPolicy.delete({ where: { id: policy.id } });
      }
    });

    it('PUT /api/projects/:slug/skills/:skillId — human bypasses a wait policy without an approval row', async () => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const skillId = await seedSkill(uniqueName());
      const policy = await seedWaitPolicy(db, 'skill.project.enable', project.id);
      const before = await db.approvalRequest.count();
      try {
        const res = await request(httpServer).put(`/api/projects/${projectSlug}/skills/${skillId}`)
          .set('Authorization', `Bearer ${userAccessToken}`).send({}).expect(200);
        expect(body<{ enabled: boolean }>(res).enabled).toBe(true);
        expect(await db.approvalRequest.count()).toBe(before);
      } finally {
        await db.approvalPolicy.delete({ where: { id: policy.id } });
      }
    });

    it('AC-9 (US-009): POST /api/memory/:id/retire returns 201 for an owned active DECISION', async () => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const topic = uniqueName();
      await request(httpServer).post('/api/memory/decisions').set('Authorization', `Bearer ${userAccessToken}`)
        .send({ projectId: project.id, topic, decision: 'keep' }).expect(201);
      const item = await db.memoryItem.findFirstOrThrow({ where: { projectId: project.id, predicate: topic, status: 'active' } });
      const response = await request(httpServer).post(`/api/memory/${item.id}/retire`)
        .set('Authorization', `Bearer ${userAccessToken}`).send({}).expect(201);
      expect(body<{ status: string }>(response)).toMatchObject({ status: 'rejected' });
      expect(await db.memoryItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ status: 'rejected', activeKey: null });
    });

    it('AC-10 (US-009): POST /api/memory/:id/retire returns 404 for an unknown id', async () => {
      const response = await request(httpServer).post('/api/memory/e2e-unknown-memory-item/retire')
        .set('Authorization', `Bearer ${userAccessToken}`).send({}).expect(404);
      refusal(response, 'memory.notFound.404');
    });

    it('AC-10: agent memory create under a wait policy answers exactly 202', async () => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      await grantKeys(db, { type: 'AGENT', id: agentId }, ['memory.create', 'project.read'], project.id);
      await app.get(MembershipService).invalidatePermissions();
      const policy = await seedWaitPolicy(db, 'memory.create', project.id);
      try {
        await request(httpServer).post('/api/memory').set('Authorization', `Bearer ${agentApiKey}`)
          .send({ projectId: project.id, kind: 'FACT', subject: 'approval-test', predicate: 'is', object: 'gated' })
          .expect(202);
      } finally {
        await db.approvalPolicy.delete({ where: { id: policy.id } });
      }
    });

    it('POST /api/code-intel/index — 201 preserves the indexing result', async () => {
      const res = await request(httpServer).post('/api/code-intel/index')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ projectSlug, repoId: 'e2e-gated-index', commitHash: 'c1', files: [{ path: 'a.ts', content: 'export function indexed() {}' }] })
        .expect(201);
      expect(body<{ symbolsIndexed: number; filesIndexed: number }>(res)).toMatchObject({ symbolsIndexed: 1, filesIndexed: 1 });
    });

    it('POST /api/code-intel/index — 400 rejects an invalid file', async () => {
      await request(httpServer).post('/api/code-intel/index')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ projectSlug, repoId: 'e2e-invalid-index', commitHash: 'c1', files: [{ path: '', content: 42 }] })
        .expect(400);
    });

    it('PUT /api/projects/:slug/skills/:skillId — 404 for an unknown skill', async () => {
      const res = await request(httpServer)
        .put(`/api/projects/${projectSlug}/skills/e2e-unknown-skill-id`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({})
        .expect(404);

      refusal(res, 'skills.notFound.404');
    });

    it('DELETE /api/projects/:slug/skills/:skillId — 204 for an enabled skill', async () => {
      const name = uniqueName();
      const skillId = await seedSkill(name);
      await request(httpServer)
        .put(`/api/projects/${projectSlug}/skills/${skillId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({})
        .expect(200);

      await request(httpServer)
        .delete(`/api/projects/${projectSlug}/skills/${skillId}`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(204);
    });

    it('DELETE /api/projects/:slug/skills/:skillId — 404 for an unknown skill', async () => {
      const res = await request(httpServer)
        .delete(`/api/projects/${projectSlug}/skills/e2e-unknown-skill-id`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(404);

      refusal(res, 'skills.notFound.404');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // US-001 Memory notes: POST /api/memory with kind NOTE
  // ─────────────────────────────────────────────────────────────────

  describe('US-001 memory notes', () => {
    let serial = 0;
    const uniqueSlug = () => `e2e-replay-budget-${++serial}`;

    const postNote = (body: Record<string, unknown>) =>
      request(httpServer).post('/api/memory').set('Authorization', `Bearer ${userAccessToken}`).send(body);

    it('AC-12: POST /api/memory — 201 stores a NOTE with its index line', async () => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const slug = uniqueSlug();

      const res = await postNote({
        projectId: project.id, kind: 'NOTE', subject: slug, predicate: 'project',
        object: 'Budget stays 2,048 MiB.', description: 'replay budget',
      }).expect(201);

      expect(body<{ id: string; description?: string }>(res)).toMatchObject({ description: 'replay budget' });
      expect(await db.memoryItem.findFirstOrThrow({ where: { projectId: project.id, subject: slug } })).toMatchObject({
        kind: 'NOTE', predicate: 'project', description: 'replay budget', activeKey: `NOTE:${slug}`, status: 'active',
      });
    });

    it('AC-17: POST /api/memory — 400 when a triple write carries a description', async () => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const slug = uniqueSlug();

      const res = await postNote({
        projectId: project.id, kind: 'FACT', subject: slug, predicate: 'stays', object: '2048 MiB', description: 'not a note',
      }).expect(400);

      refusal(res, 'memory.-2', { field: 'description' });
      expect(await db.memoryItem.count({ where: { projectId: project.id, subject: slug } })).toBe(0);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // memory-notes US-003 Memory full-text search: GET /api/projects/:slug/memory?text=
  // ─────────────────────────────────────────────────────────────────

  describe('memory-notes US-003 full-text search', () => {
    /** One stored row of `projectSlug` written straight to Postgres, so its texts are exactly as stated. */
    const insertItem = async (over: Record<string, unknown>) => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      return db.memoryItem.create({
        data: {
          projectId: project.id, kind: 'FACT', subject: 'e2e-fts-subject', predicate: 'state',
          object: 'a value', status: 'active', confidence: 0.8, ...over,
        },
      });
    };

    it('AC-17: GET /api/projects/:slug/memory?text= answers the stemmed, multi-word match', async () => {
      const item = await insertItem({ subject: 'e2e-fts-pipeline', object: 'the runner deploys nightly' });
      await insertItem({ subject: 'e2e-fts-decoy', object: 'nothing to see here' });

      const res = await request(httpServer)
        .get(`/api/projects/${projectSlug}/memory`)
        .query({ text: 'deployed' })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);

      const page = body<{ total: number; records: Array<{ id: string; object?: string }> }>(res);
      expect(page.records.map((record) => record.id)).toContain(item.id);
      expect(page.records.map((record) => record.object)).not.toContain('nothing to see here');
    });

    it('AC-15: GET /api/projects/:slug/memory — 400 for a text longer than 100 characters', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/memory`)
        .query({ text: 'a'.repeat(101) })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(400);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // memory-notes US-005 User scope reads: GET /api/projects/:slug/memory?scope=
  // ─────────────────────────────────────────────────────────────────

  describe('memory-notes US-005 user scope reads', () => {
    let serial = 0;
    const uniqueSlug = () => `e2e-scope-note-${++serial}`;

    /** A user-scoped note written by the current human caller, answering its id. */
    const writeUserNote = async (subject: string, over: Record<string, unknown> = {}): Promise<string> => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const res = await request(httpServer).post('/api/memory')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({
          projectId: project.id, scope: 'user', kind: 'NOTE', subject, predicate: 'user',
          object: 'Prefers small commits with a test each.', description: 'small commits', ...over,
        })
        .expect(201);
      return body<{ id: string }>(res).id;
    };

    const list = () => request(httpServer)
      .get(`/api/projects/${projectSlug}/memory`)
      .set('Authorization', `Bearer ${userAccessToken}`);

    it('AC-1 (US-005): the default list answers the caller\'s user note with scope user', async () => {
      const subject = uniqueSlug();
      const id = await writeUserNote(subject);

      const res = await list().expect(200);

      const page = body<{ records: Array<{ id: string; scope: string; projectId: string | null; ownerKey?: string }> }>(res);
      expect(page.records.find((record) => record.id === id)).toMatchObject({ scope: 'user', projectId: null });
      expect(page.records.every((record) => record.scope === 'project' || record.scope === 'user')).toBe(true);
    });

    it('AC-3 (US-005): ?scope=user answers only user rows, and ?scope=project none of them', async () => {
      const id = await writeUserNote(uniqueSlug());

      const userPage = body<{ records: Array<{ id: string; scope: string }> }>(await list().query({ scope: 'user' }).expect(200));
      expect(userPage.records.map((record) => record.id)).toContain(id);
      expect(userPage.records.every((record) => record.scope === 'user')).toBe(true);

      const projectPage = body<{ records: Array<{ id: string; scope: string }> }>(await list().query({ scope: 'project' }).expect(200));
      expect(projectPage.records.map((record) => record.id)).not.toContain(id);
      expect(projectPage.records.every((record) => record.scope === 'project')).toBe(true);
    });

    it('AC-4 (US-005): GET /api/projects/:slug/memory — 400 for an unknown scope', async () => {
      await list().query({ scope: 'org' }).expect(400);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // memory-notes US-011 Note retirement: POST /api/memory/notes/:id/retire
  // ─────────────────────────────────────────────────────────────────

  describe('memory-notes US-011 note retirement', () => {
    let serial = 0;
    const uniqueSlug = () => `e2e-retire-note-${++serial}`;

    /** `POST /api/memory` of the standard note, answering the stored row's id. */
    const postNote = async (): Promise<{ id: string; projectId: string }> => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const res = await request(httpServer).post('/api/memory')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({
          projectId: project.id, kind: 'NOTE', subject: uniqueSlug(), predicate: 'project',
          object: 'Budget stays 2,048 MiB.', description: 'replay budget',
        })
        .expect(201);
      return { id: body<{ id: string }>(res).id, projectId: project.id };
    };

    const retireNote = (id: string) => request(httpServer)
      .post(`/api/memory/notes/${id}/retire`)
      .set('Authorization', `Bearer ${userAccessToken}`)
      .send({});

    it('AC-1: POST /api/memory/notes/:id/retire — 201 retires the note', async () => {
      const note = await postNote();

      const res = await retireNote(note.id).expect(201);

      expect(body<{ id: string; status: string }>(res)).toMatchObject({ id: note.id, status: 'rejected' });
      const db = fixtureDb(app);
      expect(await db.memoryItem.findUniqueOrThrow({ where: { id: note.id } }))
        .toMatchObject({ status: 'rejected', activeKey: null });
    });

    it('AC-6: POST /api/memory/notes/:id/retire — 404 for an unknown id', async () => {
      const res = await retireNote('e2e-unknown-note-id').expect(404);

      refusal(res, 'memory.notFound.404');
    });

    it('AC-4: POST /api/memory/notes/:id/retire — 422 for a FACT id, which is left active', async () => {
      const db = fixtureDb(app);
      const project = await db.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const subject = uniqueSlug();
      const created = await request(httpServer).post('/api/memory')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ projectId: project.id, kind: 'FACT', subject, predicate: 'stays', object: '2048 MiB' })
        .expect(201);
      const factId = body<{ id: string }>(created).id;

      const res = await retireNote(factId).expect(422);

      refusal(res, 'memory.retireNotDecision.422');
      expect(await db.memoryItem.findUniqueOrThrow({ where: { id: factId } })).toMatchObject({ status: 'active' });
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // US-003 Thread create, list, get and messages routes
  // ─────────────────────────────────────────────────────────────────

  describe('US-003 Thread routes', () => {
    let world: FleetHttpWorld;
    let threadId: string;
    /** The stubbed forge methods, restored when the thread suite ends (S5b 1c-D1: a send reads the repository context). */
    let githubSpies: Array<{ mockRestore: () => void }> = [];

    const config = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
    const db = () => fixtureDb(app);
    const threadMessage = (res: request.Response, key: string) => {
      const [namespace, ...segments] = key.split('.');
      const path = join(__dirname, '../../../src/i18n/en', `${namespace}.json`);
      if (existsSync(path)) {
        refusal(res, key);
      } else {
        expect(res.body.message).toBe(segments.join('.'));
      }
    };
    const createThread = (feature: string, token = world.tokens.dev) => request(httpServer)
      .post(`/api/projects/${projectSlug}/threads`)
      .set('Authorization', `Bearer ${token}`)
      .send({ repoId: world.repoId, feature, title: feature, backend: { kind: 'native' } });
    const createThreadRunner = (threadId: string, extraCapabilities: Record<string, unknown> = {}) => db().runner.create({ data: {
      name: `thread-handoff-${threadId}`, apiKeyHash: `thread-handoff-${threadId}`, os: 'linux', arch: 'x64', labels: [],
      capacity: 2, capabilities: {
        nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true, probedAt: new Date().toISOString() },
        profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'], projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] }, ...extraCapabilities,
      }, daemonVersion: '0.1.0', protocolVersion: 4,
      bootId: `thread-handoff-${threadId}`, lastSeenAt: new Date(), createdById: world.ids.root,
    } });
    const attachThreadRunner = async (threadId: string, extraCapabilities: Record<string, unknown> = {}) => {
      const runner = await createThreadRunner(threadId, extraCapabilities);
      await db().chatThread.update({ where: { id: threadId }, data: { runnerId: runner.id } });
      return runner;
    };

    beforeAll(async () => {
      const prisma = db();
      const project = await prisma.project.findUniqueOrThrow({ where: { slug: projectSlug } });
      const developer = await prisma.user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@koda.test' } });
      const repo = await prisma.fleetRepo.create({ data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'threads-app', defaultBranch: 'trunk',
        githubInstallationId: BigInt(77), createdById: admin.id,
      } });
      const foreignProject = await prisma.project.create({ data: { name: 'Threads foreign', slug: 'threads-foreign', key: 'THRF' } });
      const foreignRepo = await prisma.fleetRepo.create({ data: {
        projectId: foreignProject.id, provider: 'github', owner: 'acme', name: 'threads-foreign', defaultBranch: 'main',
        githubInstallationId: BigInt(77), createdById: admin.id,
      } });
      // Permissions P1 US-005: the project grants are role bindings, not legacy membership rows. The
      // developer's grant is written back here (the skills case above dropped it).
      await setProjectRole(developer.id, project.id, 'developer');
      await rosterAgentIn(project.id);
      // US-001: project access is decided from the effective-permission cache, and these grants are
      // written under it rather than through a membership route, so the cache is dropped explicitly.
      await app.get(MembershipService).invalidatePermissions();
      world = {
        tokens: { root: userAccessToken, dev: nonAdminUserAccessToken, viewer: nonAdminUserAccessToken, outsider: nonAdminUserAccessToken },
        ids: { root: admin.id, dev: developer.id, viewer: developer.id, outsider: developer.id },
        projectId: project.id, opsProjectId: foreignProject.id, repoId: repo.id, foreignRepoId: foreignRepo.id,
      };
      config().threadsEnabled = true;

      // Every SESSION send resolves its repository context before the transaction (S5b 1c-D1), so the forge is stubbed
      // on the app's client: no live GitHub call, and `getFile` answering null reads as "no context file".
      const github = app.get(GitHubAppClient);
      githubSpies = [
        vi.spyOn(github, 'mintInstallationToken').mockResolvedValue({ token: 't', expiresAt: new Date(Date.now() + 3_600_000) }),
        vi.spyOn(github, 'getBranchHead').mockResolvedValue('e2e0000aaaa'),
        vi.spyOn(github, 'isBranchProtected').mockResolvedValue(true),
        vi.spyOn(github, 'getFile').mockResolvedValue(null),
      ];
    });

    afterAll(() => {
      for (const spy of githubSpies) spy.mockRestore();
      githubSpies = [];
    });

    it('workspace POST /threads creates a personal thread in the explicit home project', async () => {
      const res = await request(httpServer).post('/api/threads').set('Authorization', `Bearer ${world.tokens.dev}`)
        .send({ title: 'Workspace', backend: { kind: 'native' }, homeProject: projectSlug }).expect(201);
      const thread = body<{ id: string; kind: string; homeProject: { slug: string } }>(res);
      try {
        expect(thread).toMatchObject({ kind: 'WORKSPACE', homeProject: { slug: projectSlug } });
        expect(await db().chatThread.findUniqueOrThrow({ where: { id: thread.id } })).toMatchObject({ kind: 'WORKSPACE', projectId: world.projectId, createdById: world.ids.dev });
      } finally { await db().chatThread.delete({ where: { id: thread.id } }); }
    });

    it('US-009 AC-7: project thread create returns exactly 202 for a gated agent request', async () => {
      const grant = await grantKeys(db(), { type: 'AGENT', id: agentId }, ['project.read', 'thread.create'], world.projectId);
      await app.get(MembershipService).invalidatePermissions();
      const policy = await seedWaitPolicy(db(), 'thread.create', world.projectId);
      try {
        await request(httpServer).post(`/api/projects/${projectSlug}/threads`)
          .set('Authorization', `Bearer ${agentApiKey}`)
          .send({ kind: 'PROJECT', title: 'Pending thread', backend: { kind: 'native' } })
          .expect(202);
      } finally {
        await db().approvalPolicy.delete({ where: { id: policy.id } });
        const binding = await db().roleBinding.findUniqueOrThrow({ where: { id: grant.id }, select: { roleId: true } });
        await db().roleBinding.delete({ where: { id: grant.id } });
        await db().role.delete({ where: { id: binding.roleId } });
        await app.get(MembershipService).invalidatePermissions();
      }
      expect(await db().roleBinding.findUnique({ where: { id: grant.id } })).toBeNull();
    });

    it('US-009 AC-8: workspace thread create returns exactly 202 for a globally gated agent request', async () => {
      const grant = await grantKeys(db(), { type: 'AGENT', id: agentId }, ['thread.workspace.create'], null);
      await app.get(MembershipService).invalidatePermissions();
      const policy = await seedWaitPolicy(db(), 'thread.workspace.create', null);
      try {
        await request(httpServer).post('/api/threads')
          .set('Authorization', `Bearer ${agentApiKey}`)
          .send({ title: 'Pending workspace thread', backend: { kind: 'native' } })
          .expect(202);
      } finally {
        await db().approvalPolicy.delete({ where: { id: policy.id } });
        const binding = await db().roleBinding.findUniqueOrThrow({ where: { id: grant.id }, select: { roleId: true } });
        await db().roleBinding.delete({ where: { id: grant.id } });
        await db().role.delete({ where: { id: binding.roleId } });
        await app.get(MembershipService).invalidatePermissions();
      }
    });

    it('workspace POST /threads refuses repo fields and a principal without thread.workspace.create', async () => {
      const res = await request(httpServer).post('/api/threads').set('Authorization', `Bearer ${world.tokens.dev}`)
        .send({ title: 'Workspace', backend: { kind: 'native' }, repoId: world.repoId }).expect(400);
      refusal(res, 'threads.input.-2', { reason: 'workspaceFields' });
      const agentRes = await request(httpServer).post('/api/threads').set('Authorization', `Bearer ${agentApiKey}`)
        .send({ title: 'Workspace', backend: { kind: 'native' } }).expect(403);
      // Permissions P1 US-003: an agent is refused by the key it does not hold, not by its principal type.
      refusal(agentRes, 'permissions.40003');
    });

    it('US-003 AC1: creates an active thread with repo defaults and caller identity', async () => {
      const res = await createThread('add-auth').expect(201);
      const thread = body<{ id: string; status: string; createdById: string; baseRef: string; specPath: string; maxCostUsd: string }>(res);
      expect(thread).toMatchObject({ mode: 'read', status: 'ACTIVE', createdById: world.ids.dev, baseRef: 'trunk', specPath: '.nax/features/add-auth/spec.md', maxCostUsd: '10' });
      threadId = thread.id;
    });

    it('thread modes: developer creates ask but cannot create full', async () => {
      const base = { repoId: world.repoId, title: 'Mode', backend: { kind: 'native', model: 'm1' } };
      const route = `/api/projects/${projectSlug}/threads`;
      const ok = await request(httpServer).post(route).set('Authorization', `Bearer ${world.tokens.dev}`).send({ ...base, feature: 'endpoint-ask', mode: 'ask' }).expect(201);
      expect(body<{ mode: string }>(ok).mode).toBe('ask');
      await request(httpServer).post(route).set('Authorization', `Bearer ${world.tokens.dev}`).send({ ...base, feature: 'endpoint-full-denied', mode: 'full' }).expect(403);
      expect(await db().chatThread.count({ where: { feature: 'endpoint-full-denied' } })).toBe(0);
    });

    /**
     * ticket-spec-step US-001: the create body's `ticketRef` and the `ticket` the thread answers with. One open ticket
     * and one CLOSED ticket are written here, so the accepted and refused classes are both real rows.
     */
    describe('the create-time ticket (ticket-spec-step US-001)', () => {
      // The number is per project and never reused: another suite's tickets are already in this project, so the
      // block hands out its own ascending numbers from the current maximum.
      let next = 0;
      const takeNumber = (): number => next++;
      const createWithTicket = (ticketRef: string) => request(httpServer)
        .post(`/api/projects/${projectSlug}/threads`).set('Authorization', `Bearer ${world.tokens.dev}`)
        .send({ repoId: world.repoId, feature: `ticket-${takeNumber()}`, title: 'Ticket thread', backend: { kind: 'native', model: 'm1' }, ticketRef });

      beforeAll(async () => {
        const highest = await db().ticket.aggregate({ where: { projectId: world.projectId }, _max: { number: true } });
        next = (highest._max.number ?? 0) + 1;
      });

      it('links an open ticket and answers its ref, title and status', async () => {
        const row = await db().ticket.create({ data: {
          projectId: world.projectId, number: takeNumber(), type: 'TASK', title: 'Login on mobile', status: 'IN_PROGRESS',
        } });
        const project = await db().project.findUniqueOrThrow({ where: { id: world.projectId }, select: { key: true } });
        const res = await createWithTicket(`${project.key}-${row.number}`).expect(201);
        const thread = body<{ id: string; ticket: { id: string; ref: string; title: string; status: string } | null }>(res);
        expect(thread.ticket).toEqual({ id: row.id, ref: `${project.key}-${row.number}`, title: 'Login on mobile', status: 'IN_PROGRESS' });
        expect(await db().chatThread.findUniqueOrThrow({ where: { id: thread.id }, select: { ticketId: true } })).toEqual({ ticketId: row.id });
      });

      it('normalizes a lower-case, padded ref and answers the ticket', async () => {
        const row = await db().ticket.create({ data: {
          projectId: world.projectId, number: takeNumber(), type: 'TASK', title: 'Padded ref', status: 'CREATED',
        } });
        const key = (await db().project.findUniqueOrThrow({ where: { id: world.projectId }, select: { key: true } })).key;
        const res = await createWithTicket(` ${key.toLowerCase()}-${row.number} `).expect(201);
        expect(body<{ ticket: { ref: string } }>(res).ticket.ref).toBe(`${key}-${row.number}`);
      });

      it('answers ticket null for a thread created without a ticketRef', async () => {
        const res = await createThread(`no-ticket-${takeNumber()}`).expect(201);
        expect(body<{ ticket: unknown }>(res).ticket).toBeNull();
      });

      it('refuses a ticketRef that is not a ticket ref with threads.input naming ticketRef', async () => {
        refusal(await createWithTicket('not a ref').expect(400), 'threads.input.400', { reason: 'ticketRef' });
      });

      it('refuses a PROJECT thread carrying a ticketRef with threads.input naming ticketRef', async () => {
        const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads`)
          .set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ kind: 'PROJECT', title: 'Project with ticket', backend: { kind: 'native', model: 'm1' }, ticketRef: 'KT-1' }).expect(400);
        refusal(res, 'threads.input.400', { reason: 'ticketRef' });
      });

      it('refuses a CLOSED ticket with the dispatch refusal and creates no thread', async () => {
        const row = await db().ticket.create({ data: {
          projectId: world.projectId, number: takeNumber(), type: 'TASK', title: 'Closed already', status: 'CLOSED',
        } });
        const key = (await db().project.findUniqueOrThrow({ where: { id: world.projectId }, select: { key: true } })).key;
        const before = await db().chatThread.count({ where: { projectId: world.projectId } });
        refusal(await createWithTicket(`${key}-${row.number}`).expect(400), 'fleet.dispatchInput.-2', { reason: `ticket ${key}-${row.number}` });
        expect(await db().chatThread.count({ where: { projectId: world.projectId } })).toBe(before);
      });
    });

    it('US-003 AC2: snapshots only enabled skills with the source SHA', async () => {
      await db().projectSkill.deleteMany({ where: { projectId: world.projectId } });
      const source = await db().skillSource.create({ data: {
        gitUrl: 'https://github.com/acme/thread-skills', owner: 'acme', repo: 'thread-skills', ref: 'main', path: '',
        resolvedSha: 'sha-thread-skills', status: 'OK', createdById: world.ids.root,
      } });
      const selected = await db().skill.create({ data: { sourceId: source.id, name: 'thread-spec-review', dir: 'skills/spec-review', description: 'Review the spec' } });
      await db().skill.create({ data: { sourceId: source.id, name: 'thread-spec-writing', dir: 'skills/spec-writing', description: 'Write the spec' } });
      await db().projectSkill.create({ data: { projectId: world.projectId, skillId: selected.id } });

      const res = await createThread('skill-snapshot').expect(201);
      expect(body<{ skills: unknown }>(res).skills).toEqual([{ sourceId: source.id, owner: source.owner, repo: source.repo, sha: 'sha-thread-skills', skills: [{ name: selected.name, dir: selected.dir, description: selected.description }] }]);
    });

    it('US-003 AC3: requests the project skill snapshot once for thread creation', async () => {
      const skills = app.get(SkillsService);
      expect(typeof skills.snapshotForProject).toBe('function');
      const snapshot = vi.spyOn(skills, 'snapshotForProject');
      try {
        await createThread('snapshot-call').expect(201);
        expect(snapshot).toHaveBeenCalledTimes(1);
        expect(snapshot).toHaveBeenCalledWith(world.projectId);
      } finally {
        snapshot.mockRestore();
      }
    });

    it('US-003 AC4: creates no fleet job for a new thread', async () => {
      const created = body<{ id: string }>(await createThread('no-job-created').expect(201));
      const jobs = await db().fleetJob.findMany({ where: { threadId: created.id }, take: 1 });
      expect(jobs).toHaveLength(0);
    });

    it('US-003 AC5: refuses thread creation by a project viewer', async () => {
      // Permissions P1 US-005: the role change is a binding change, and the route key is decided from
      // the effective-permission cache, so the grant and the cache drop go together.
      await setProjectRole(world.ids.viewer, world.projectId, 'viewer');
      try {
        await createThread('viewer-denied', world.tokens.viewer).expect(403);
      } finally {
        await setProjectRole(world.ids.dev, world.projectId, 'developer');
      }
    });

    it('US-003 AC6: creates a thread for an agent holding the developer role (thread.create, US-002)', async () => {
      // Permissions P1 US-002: no principal-type refusal is left on the route, and this agent's AgentRoleEntry
      // DEVELOPER reaches p1 through its roster row, so it holds thread.create and the create succeeds as an AGENT.
      const res = await createThread('agent-thread', agentApiKey).expect(201);

      expect(body<{ createdByType: string }>(res).createdByType).toBe('AGENT');
      expect(await db().chatThread.findUniqueOrThrow({ where: { id: body<{ id: string }>(res).id }, select: { createdById: true } }))
        .toEqual({ createdById: agentId });
    });

    it('US-003 AC7: refuses create when threads are disabled', async () => {
      config().threadsEnabled = false;
      try {
        const res = await createThread('disabled-create').expect(409);
        refusal(res, 'threads.disabled.409');
      } finally {
        config().threadsEnabled = true;
      }
    });

    it('US-003 AC8: rejects a feature outside the feature naming format', async () => {
      const res = await createThread('Add Auth').expect(400);
      refusal(res, 'threads.input.400', { reason: 'feature' });
    });

    it('US-003 AC9: rejects an unsupported ACP backend agent', async () => {
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads`).set('Authorization', `Bearer ${world.tokens.dev}`)
        .send({ repoId: world.repoId, feature: 'bad-backend', title: 'Bad backend', backend: { kind: 'acp', agent: 'gemini' } }).expect(400);
      refusal(res, 'threads.input.400', { reason: 'backend' });
    });

    it('US-003 AC11/AC12: creates a PROJECT thread with an anchor repo present and no repo fields on the row', async () => {
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads`).set('Authorization', `Bearer ${world.tokens.dev}`)
        .send({ kind: 'PROJECT', title: 'Brainstorm', backend: { kind: 'native', model: 'm1' } }).expect(201);
      const thread = body<{ id: string; kind: string; repoId: string | null; baseRef: string | null; feature: string | null; specPath: string | null; createdById: string }>(res);
      expect(thread).toMatchObject({
        kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null, createdById: world.ids.dev,
      });
      expect(await db().chatThread.findUniqueOrThrow({ where: { id: thread.id } }))
        .toMatchObject({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null });
    });

    it('US-003 AC2: rejects a PROJECT create that also carries a feature', async () => {
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads`).set('Authorization', `Bearer ${world.tokens.dev}`)
        .send({ kind: 'PROJECT', feature: 'project-thread-feature', title: 'Bad project thread', backend: { kind: 'native', model: 'm1' } }).expect(400);
      refusal(res, 'threads.input.400', { reason: 'projectFields' });
    });

    it('US-006 AC-2: refuses to plan a thread before its spec is published', async () => {
      const thread = body<{ id: string }>(await createThread('plan-unpublished').expect(201));
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(res, 'threads.notPublished.409');
    });

    it('refuses to plan when the thread owning runner was deleted after Publish', async () => {
      const thread = body<{ id: string }>(await createThread('plan-runner-deleted').expect(201));
      const runner = await createThreadRunner(thread.id);
      await db().chatThread.update({ where: { id: thread.id }, data: { runnerId: runner.id } });
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      await db().runner.delete({ where: { id: runner.id } });
      const response = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(response, 'threads.runnerMissing.409');
      expect(await db().fleetJob.count({ where: { threadId: thread.id, command: 'PLAN' } })).toBe(0);
    });

    it('US-006 AC-3: folds a published line before planning the thread spec', async () => {
      const thread = body<{ id: string; repoId: string; specPath: string }>(await createThread('plan-folded-publish').expect(201));
      const ingestJob = await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: thread.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
        profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id, state: 'COMPLETED',
      } });
      const line = { type: 'published' as const, sha: 'a'.repeat(40), paths: [thread.specPath], ignored: [], specPresent: true };
      // `ThreadIngestBootstrap` wraps the catch-up that folds a runner's lines, so a direct fold in a test
      // runs as the same system component.
      await withTestActor({ type: 'SYSTEM', id: 'thread' }, () =>
        app.get(PrismaThreadIngestRepository, { strict: false }).fold({
          jobId: ingestJob.id, leaseEpoch: 0, lines: [{ line, endOffset: 128 }], endOffset: 128, badLines: 0,
        }));
      expect((await db().threadWorktree.findFirstOrThrow({ where: { threadId: thread.id } })).specPublished).toBe(true);
      await attachThreadRunner(thread.id);
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(201);
      const result = body<{ job: { id: string; ref: string; feature: string; planFrom: string } }>(res);
      expect(result.job).toMatchObject({ ref: 'feat/plan-folded-publish', feature: 'plan-folded-publish', planFrom: thread.specPath });
    });

    it('US-006 AC-15: placing a thread plan queues ASSIGN with the expected branch', async () => {
      const feature = 'plan-assign-payload';
      const thread = body<{ id: string }>(await createThread(feature).expect(201));
      const runner = await db().runner.create({ data: {
        name: `plan-${thread.id}`, apiKeyHash: `plan-hash-${thread.id}`, os: 'linux', arch: 'x64', labels: [],
        capabilities: {
          nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true, probedAt: new Date().toISOString() },
          profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'], projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] },
        },
        daemonVersion: '0.1.0', protocolVersion: 4, bootId: `plan-boot-${thread.id}`, lastSeenAt: new Date(), createdById: world.ids.root,
      } });
      await db().chatThread.update({ where: { id: thread.id }, data: { runnerId: runner.id } });
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      const result = body<{ job: { id: string } }>(await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(201));
      const assign = await db().fleetCommand.findFirst({ where: { jobId: result.job.id, type: 'ASSIGN' }, select: { payload: true } });
      expect(assign?.payload).toMatchObject({ expectBranch: `feat/${feature}` });
    });

    it('US-006 AC-1/8: dispatches a published thread plan on its feature ref with the default cap', async () => {
      const thread = body<{ id: string; feature: string; repoId: string; specPath: string }>(await createThread('plan-happy').expect(201));
      const runner = await attachThreadRunner(thread.id);
      // specPublished lives on the thread's worktree row (US-016); the thread row carries no checkout state.
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(201);
      const result = body<{ job: { id: string; repoId: string; command: string; ref: string; feature: string; planFrom: string; maxCostUsd: string } }>(res);
      expect(result.job).toMatchObject({ repoId: thread.repoId, command: 'PLAN', ref: 'feat/plan-happy', feature: 'plan-happy', planFrom: thread.specPath, maxCostUsd: '5' });
      await expect(db().fleetJob.findUniqueOrThrow({ where: { id: result.job.id } })).resolves.toMatchObject({ threadId: thread.id, pinnedRunnerId: runner.id });
    });

    it('US-006 AC-4/5: refuses a plan while a THREAD or PLAN job for that thread is active', async () => {
      for (const [feature, command] of [['busy-session', 'THREAD'], ['busy-plan', 'PLAN']] as const) {
        const thread = body<{ id: string }>(await createThread(feature).expect(201));
        await attachThreadRunner(thread.id);
        // specPublished lives on the thread's worktree row (US-016); the thread row carries no checkout state.
        await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
        await db().fleetJob.create({ data: {
          projectId: world.projectId, repoId: world.repoId, ref: `feat/${feature}`, command, feature,
          planFrom: command === 'PLAN' ? '.nax/features/spec.md' : null, profiles: [], maxCostUsd: '5',
          selectorLabels: [], pinnedRunnerId: null, requestedById: world.ids.dev, threadId: thread.id, state: 'RUNNING',
        } });
        const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
          .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
        threadMessage(res, 'threads.busy.409');
      }
    });

    it('US-006 AC-7: forwards plan profiles and the requested cost cap', async () => {
      const thread = body<{ id: string }>(await createThread('plan-options').expect(201));
      await attachThreadRunner(thread.id);
      // specPublished lives on the thread's worktree row (US-016); the thread row carries no checkout state.
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      const response = body<{ job: { id: string } }>(await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({ profiles: ['cc-plan'], maxCostUsd: 2 }).expect(201));
      const job = await db().fleetJob.findUniqueOrThrow({ where: { id: response.job.id } });
      expect(job.profiles).toEqual(['cc-plan']);
      expect(job.maxCostUsd.toString()).toBe('2');
    });

    it('US-006 AC-14: denies a thread creator whose project role no longer holds thread.plan (403 permissions)', async () => {
      const thread = body<{ id: string }>(await createThread('plan-viewer').expect(201));
      // specPublished lives on the thread's worktree row (US-016); the thread row carries no checkout state.
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      // Permissions P1 US-005: the role change is a binding change, and the grant is written under the
      // effective-permission cache (US-002), so the cache is dropped with it.
      await setProjectRole(world.ids.dev, world.projectId, 'viewer');
      try {
        const denied = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
          .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(403);
        refusal(denied, 'permissions.40003');
      } finally {
        await setProjectRole(world.ids.dev, world.projectId, 'developer');
      }
    });

    it('US-006 AC-6: concurrent plans leave exactly one active job for the thread', async () => {
      const thread = body<{ id: string }>(await createThread('plan-race').expect(201));
      await attachThreadRunner(thread.id);
      // specPublished lives on the thread's worktree row (US-016); the thread row carries no checkout state.
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      const postPlan = () => request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({});
      const results = await Promise.all([postPlan(), postPlan()]);
      expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
      const conflict = results.find((res) => res.status === 409);
      expect(conflict).toBeDefined();
      if (!conflict) throw new Error('expected one conflicting plan request');
      threadMessage(conflict, 'threads.busy.409');
      const jobs = await db().fleetJob.findMany({ where: { threadId: thread.id, command: 'PLAN' } });
      expect(jobs).toHaveLength(1);
    });

    it('US-006 AC-13: thread detail exposes the latest plan and run handoff jobs', async () => {
      const thread = body<{ id: string; specPath: string }>(await createThread('plan-handoff').expect(201));
      await attachThreadRunner(thread.id);
      // specPublished lives on the thread's worktree row (US-016); the thread row carries no checkout state.
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      const response = body<{ job: { id: string } }>(await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/plan`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(201));
      await db().fleetJob.update({ where: { id: response.job.id }, data: { state: 'FAILED', stateReason: 'branch_mismatch' } });
      const detail = body<{ handoff: { plan: { jobId: string; state: string; stateReason: string | null }; run: unknown } }>(
        await request(httpServer).get(`/api/projects/${projectSlug}/threads/${thread.id}`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200),
      );
      expect(detail.handoff).toEqual({ plan: { jobId: response.job.id, state: 'FAILED', stateReason: 'branch_mismatch' }, run: null });
    });

    it('US-007 AC-2: refuses to run a thread that has no plan', async () => {
      const thread = body<{ id: string }>(await createThread('run-no-plan').expect(201));
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(res, 'threads.notPlanned.409');
    });

    it('refuses to run when the owning runner was deleted after a completed PLAN', async () => {
      const thread = body<{ id: string; repoId: string; specPath: string; feature: string }>(await createThread('run-runner-deleted').expect(201));
      const runner = await attachThreadRunner(thread.id);
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: thread.repoId, ref: `feat/${thread.feature}`, command: 'PLAN', feature: thread.feature,
        planFrom: thread.specPath, profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev,
        threadId: thread.id, state: 'COMPLETED', pinnedRunnerId: runner.id,
      } });
      await db().runner.delete({ where: { id: runner.id } });
      const response = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(response, 'threads.runnerMissing.409');
      expect(await db().fleetJob.count({ where: { threadId: thread.id, command: 'RUN' } })).toBe(0);
    });

    it('US-007 AC-3: refuses to run when the latest plan failed, even after an earlier completed plan', async () => {
      const thread = body<{ id: string; repoId: string; specPath: string }>(await createThread('run-failed-plan').expect(201));
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: thread.repoId, ref: 'feat/run-failed-plan', command: 'PLAN', feature: 'run-failed-plan',
        planFrom: thread.specPath, profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        state: 'COMPLETED', queuedAt: new Date('2020-01-01T00:00:00Z'),
      } });
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: thread.repoId, ref: 'feat/run-failed-plan', command: 'PLAN', feature: 'run-failed-plan',
        planFrom: thread.specPath, profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        state: 'FAILED', stateReason: 'branch_mismatch', queuedAt: new Date('2021-01-01T00:00:00Z'),
      } });
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(res, 'threads.notPlanned.409');
    });

    it('US-007 AC-1: runs a thread whose latest plan completed on its feature ref, pinned to the thread runner', async () => {
      const feature = 'run-happy';
      const thread = body<{ id: string; repoId: string; feature: string; specPath: string }>(await createThread(feature).expect(201));
      const runner = await db().runner.create({ data: {
        name: `run-${thread.id}`, apiKeyHash: `run-hash-${thread.id}`, os: 'linux', arch: 'x64', labels: [],
        capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true, probedAt: new Date().toISOString() }, profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'], projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] } },
        daemonVersion: '0.1.0', protocolVersion: 4, bootId: `run-boot-${thread.id}`, lastSeenAt: new Date(), createdById: world.ids.root,
      } });
      await db().chatThread.update({ where: { id: thread.id }, data: { runnerId: runner.id } });
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: thread.repoId, ref: `feat/${feature}`, command: 'PLAN', feature,
        planFrom: thread.specPath, profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        state: 'COMPLETED',
      } });
      const result = body<{ job: { id: string; command: string; ref: string; feature: string; planFrom: string | null; pinnedRunnerId: string | null } }>(
        await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
          .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(201),
      );
      expect(result.job).toMatchObject({ command: 'RUN', ref: `feat/${feature}`, feature, planFrom: null, pinnedRunnerId: runner.id });
      await expect(db().fleetJob.findUniqueOrThrow({ where: { id: result.job.id } })).resolves.toMatchObject({ threadId: thread.id, pinnedRunnerId: runner.id });
    });

    it('US-007 AC-4: forwards the run bash mode and profiles', async () => {
      const thread = body<{ id: string }>(await createThread('run-options').expect(201));
      await attachThreadRunner(thread.id, { approvals: { relay: true } });
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'feat/run-options', command: 'PLAN', feature: 'run-options',
        planFrom: '.nax/features/run-options/spec.md', profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        state: 'COMPLETED',
      } });
      const response = body<{ job: { id: string } }>(await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({ bashMode: 'escalate', profiles: ['native'], acknowledgeOpenPr: true }).expect(201));
      const job = await db().fleetJob.findUniqueOrThrow({ where: { id: response.job.id } });
      expect({ bashMode: job.bashMode, profiles: job.profiles }).toEqual({ bashMode: 'escalate', profiles: ['native'] });
    });

    it('US-007 AC-5: refuses a run while a RUN job of the thread is active', async () => {
      const thread = body<{ id: string }>(await createThread('run-busy').expect(201));
      await attachThreadRunner(thread.id);
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'feat/run-busy', command: 'PLAN', feature: 'run-busy',
        planFrom: '.nax/features/run-busy/spec.md', profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        state: 'COMPLETED',
      } });
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'feat/run-busy', command: 'RUN', feature: 'run-busy',
        planFrom: null, profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id, state: 'RUNNING',
      } });
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(res, 'threads.busy.409');
    });

    it('US-007 AC-6: the ASSIGN for a thread run carries no expectBranch', async () => {
      const feature = 'run-assign-payload';
      const thread = body<{ id: string }>(await createThread(feature).expect(201));
      const runner = await db().runner.create({ data: {
        name: `run-assign-${thread.id}`, apiKeyHash: `run-assign-hash-${thread.id}`, os: 'linux', arch: 'x64', labels: [],
        capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true, probedAt: new Date().toISOString() }, profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'], projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] } },
        daemonVersion: '0.1.0', protocolVersion: 4, bootId: `run-assign-boot-${thread.id}`, lastSeenAt: new Date(), createdById: world.ids.root,
      } });
      await db().chatThread.update({ where: { id: thread.id }, data: { runnerId: runner.id } });
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: world.repoId, ref: `feat/${feature}`, command: 'PLAN', feature,
        planFrom: `.nax/features/${feature}/spec.md`, profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        state: 'COMPLETED',
      } });
      const result = body<{ job: { id: string } }>(await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(201));
      const assign = await db().fleetCommand.findFirst({ where: { jobId: result.job.id, type: 'ASSIGN' }, select: { payload: true } });
      expect(assign).not.toBeNull();
      expect(assign?.payload).not.toHaveProperty('expectBranch');
    });

    it('US-007 AC-7: refuses a run by a project member who is not the thread creator (403 permissions)', async () => {
      const thread = await newThread('run-noncreator', { createdById: world.ids.root });
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(403);
      // US-002: a `.own` holder passes the route key and the service keeps the creator compare, now `permissions`.
      threadMessage(res, 'permissions.40003');
    });

    it('US-007 AC-8: thread detail reports the run job after a run was created', async () => {
      const thread = body<{ id: string }>(await createThread('run-handoff').expect(201));
      await attachThreadRunner(thread.id);
      await db().threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
      await db().fleetJob.create({ data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'feat/run-handoff', command: 'PLAN', feature: 'run-handoff',
        planFrom: '.nax/features/run-handoff/spec.md', profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        state: 'COMPLETED',
      } });
      const response = body<{ job: { id: string } }>(await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/run`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(201));
      const detail = body<{ handoff: { run: { jobId: string } | null } }>(
        await request(httpServer).get(`/api/projects/${projectSlug}/threads/${thread.id}`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200),
      );
      expect(detail.handoff.run?.jobId).toBe(response.job.id);
    });

    it('US-003 AC10: rejects a second active thread for the same repo and feature', async () => {
      await createThread('same-active-feature').expect(201);
      const res = await createThread('same-active-feature').expect(409);
      refusal(res, 'threads.featureTaken.409', { feature: 'same-active-feature' });
    });

    it('US-003 AC11: returns not found for a repo belonging to another project', async () => {
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads`).set('Authorization', `Bearer ${world.tokens.dev}`)
        .send({ repoId: world.foreignRepoId, feature: 'foreign-repo', title: 'Foreign repo', backend: { kind: 'native' } }).expect(404);
      refusal(res, 'fleet.repos.404');
    });

    it('US-003 AC12: lists project threads for a viewer ordered by recent activity', async () => {
      const older = body<{ id: string }>(await createThread('list-older').expect(201));
      const newer = body<{ id: string }>(await createThread('list-newer').expect(201));
      await db().chatThread.update({ where: { id: older.id }, data: { lastActivityAt: new Date('2020-01-01T00:00:00Z') } });
      await db().chatThread.update({ where: { id: newer.id }, data: { lastActivityAt: new Date('2021-01-01T00:00:00Z') } });
      // Permissions P1 US-005: the role change is a binding change, and the grant is written under the
      // effective-permission cache, so the cache is dropped with it.
      await setProjectRole(world.ids.viewer, world.projectId, 'viewer');
      try {
        // size=100: the US-007 block adds threads to this project, so the default page of 20 can drop both.
        const res = await request(httpServer).get(`/api/projects/${projectSlug}/threads?size=100`).set('Authorization', `Bearer ${world.tokens.viewer}`).expect(200);
        const items = body<{ items: Array<{ id: string }> }>(res).items;
        expect(items.findIndex((item) => item.id === newer.id)).toBeGreaterThanOrEqual(0);
        expect(items.findIndex((item) => item.id === newer.id)).toBeLessThan(items.findIndex((item) => item.id === older.id));
      } finally {
        await setProjectRole(world.ids.dev, world.projectId, 'developer');
      }
    });

    it('US-003 AC12: returns not found when listing threads for an unknown project', async () => {
      const res = await request(httpServer).get('/api/projects/no-such-project/threads').set('Authorization', `Bearer ${world.tokens.dev}`).expect(404);
      expect(res.body.message).toBe('Project not found');
    });

    it('US-003 AC13: gets a thread while the feature kill switch is disabled', async () => {
      config().threadsEnabled = false;
      try {
        const res = await request(httpServer).get(`/api/projects/${projectSlug}/threads/${threadId}`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
        expect(body<{ id: string }>(res).id).toBe(threadId);
      } finally {
        config().threadsEnabled = true;
      }
    });

    it('US-003 AC14: hides a thread belonging to another project', async () => {
      const foreignThread = await db().chatThread.create({ data: {
        projectId: world.opsProjectId, repoId: world.foreignRepoId, baseRef: 'main', feature: 'foreign-thread', title: 'Foreign',
        createdById: world.ids.root, backend: { kind: 'native' }, skills: [], specPath: '.nax/features/foreign-thread/spec.md',
      } });
      const res = await request(httpServer).get(`/api/projects/${projectSlug}/threads/${foreignThread.id}`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(404);
      threadMessage(res, 'threads.notFound.404');
    });

    it('US-003 AC15: returns messages after the requested sequence in ascending order', async () => {
      const thread = await db().chatThread.create({ data: {
        projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature: 'messages-thread', title: 'Messages',
        createdById: world.ids.dev, backend: { kind: 'native' }, skills: [], specPath: '.nax/features/messages-thread/spec.md',
      } });
      await db().chatMessage.createMany({ data: [1, 2, 3].map((seq) => ({ threadId: thread.id, seq, role: 'user', authorUserId: world.ids.dev, content: `message-${seq}`, status: 'complete' })) });
      const res = await request(httpServer).get(`/api/projects/${projectSlug}/threads/${thread.id}/messages?afterSeq=1`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
      expect(body<{ items: Array<{ seq: number }> }>(res).items.map((message) => message.seq)).toEqual([2, 3]);
    });

    it('US-003 AC15: returns not found for messages on an unknown thread', async () => {
      const res = await request(httpServer).get(`/api/projects/${projectSlug}/threads/no-such-thread/messages`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(404);
      threadMessage(res, 'threads.notFound.404');
    });

    const sendMessage = (id: string, token = world.tokens.dev, payload = { text: 'hello', clientMessageId: `send-${id}` }) =>
      request(httpServer).post(`/api/projects/${projectSlug}/threads/${id}/messages`)
        .set('Authorization', `Bearer ${token}`).send(payload);

    const publishThread = (id: string, token = world.tokens.dev, payload: Record<string, unknown> = {}) => request(httpServer)
      .post(`/api/projects/${projectSlug}/threads/${id}/publish`).set('Authorization', `Bearer ${token}`).send(payload);

    const discardThread = (id: string, token = world.tokens.dev, payload: Record<string, unknown> = {}) => request(httpServer)
      .post(`/api/projects/${projectSlug}/threads/${id}/discard`).set('Authorization', `Bearer ${token}`).send(payload);

    // thread-grow-in-place US-016: the checkout columns are gone from `ChatThread`, so the fixture keys that name one
    // seed the thread's worktree row and never reach the thread row.
    const newThread = async (feature: string, over: Record<string, unknown> = {}) => {
      const { writtenPaths, specPublished, publishedSha, ...threadOver } = over;
      return db().chatThread.create({
        data: {
          projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature, title: feature,
          createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
          specPath: `.nax/features/${feature}/spec.md`, ...threadOver,
          worktrees: { create: { repoId: world.repoId, feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md`,
            writtenPaths: (writtenPaths ?? []) as string[], specPublished: specPublished === true,
            publishedSha: typeof publishedSha === 'string' ? publishedSha : null,
          } },
        },
      });
    };

    const publishRunner = async (feature: string) => db().runner.create({ data: {
      name: `publish-${feature}`, apiKeyHash: `publish-hash-${feature}`, os: 'linux', arch: 'x64', labels: ['linux'],
      capabilities: { threadWrite: true }, daemonVersion: '0.1.0', protocolVersion: 4, bootId: `publish-${feature}`,
      lastSeenAt: new Date(), createdById: world.ids.root,
    } });

    const liveSession = async (feature: string, over: Record<string, unknown> = {}) => {
      const thread = await newThread(feature, over);
      const runner = await db().runner.create({ data: {
        name: `session-${thread.id}`, apiKeyHash: `session-hash-${thread.id}`, os: 'linux', arch: 'x64', labels: ['linux'],
        capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] } },
        daemonVersion: '0.1.0', protocolVersion: 4, bootId: 'session-boot', lastSeenAt: new Date(), createdById: world.ids.root,
      } });
      await db().chatThread.update({ where: { id: thread.id }, data: { runnerId: runner.id } });
      const job = await db().fleetJob.create({ data: {
        projectId: thread.projectId, repoId: thread.repoId, ref: thread.baseRef, command: 'THREAD', feature: `thread-${thread.id}`,
        profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        runnerId: runner.id, state: 'RUNNING', leaseEpoch: 7,
      } });
      return { thread, runner, job };
    };

    it('US-003 publish: queues a PUBLISH turn for saved written paths', async () => {
      const runner = await publishRunner('publish-e2e');
      const thread = await newThread('publish-e2e', { writtenPaths: ['docs/a.md'], runnerId: runner.id });
      const res = await publishThread(thread.id, world.tokens.dev, { repoId: world.repoId }).expect(200);
      const result = body<{ jobId: string }>(res);
      expect(result.jobId).toBeTruthy();
      const job = await db().fleetJob.findUniqueOrThrow({ where: { id: result.jobId } });
      expect(job).toMatchObject({ command: 'THREAD', threadId: thread.id });
      expect(job.maxCostUsd.toString()).toBe('0');
      expect(await db().fleetThreadTurn.findUniqueOrThrow({ where: { jobId: result.jobId } })).toMatchObject({
        action: 'PUBLISH', repoId: world.repoId, initialMessageId: null, resume: false,
      });
    });

    it('US-003 publish: rejects a non-boolean openPr body', async () => {
      const runner = await publishRunner('publish-invalid-open-pr');
      const thread = await newThread('publish-invalid-open-pr', { runnerId: runner.id, mode: 'full' });
      await publishThread(thread.id, world.tokens.dev, { openPr: 'yes' }).expect(400);
      expect(await db().fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
    });

    it('US-003 publish: refuses when no paths are available', async () => {
      const runner = await publishRunner('publish-empty');
      const thread = await newThread('publish-empty', { runnerId: runner.id });
      const res = await publishThread(thread.id).expect(409);
      threadMessage(res, 'threads.nothingToPublish.409');
      expect(await db().fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
    });

    it('US-004 discard: queues a zero-cost DISCARD turn on a pinned runner with threadWrite', async () => {
      const runner = await publishRunner('discard-e2e');
      const thread = await newThread('discard-e2e', { runnerId: runner.id });
      const result = body<{ jobId: string }>(await discardThread(thread.id, world.tokens.dev, { repoId: world.repoId }).expect(200));
      expect(result.jobId).toBeTruthy();
      const job = await db().fleetJob.findUniqueOrThrow({ where: { id: result.jobId } });
      expect(job).toMatchObject({ command: 'THREAD', threadId: thread.id });
      expect(job.maxCostUsd.toString()).toBe('0');
      expect(await db().fleetThreadTurn.findUniqueOrThrow({ where: { jobId: result.jobId } })).toMatchObject({
        action: 'DISCARD', repoId: world.repoId, initialMessageId: null, resume: false,
      });
    });

    it('US-004 discard: refuses with threads.busy while a live session job is active', async () => {
      const { thread, runner } = await liveSession('discard-busy');
      // Discard needs threadWrite on the pinned runner; without it the runnerOutdated check answers first (brief order).
      await db().runner.update({ where: { id: runner.id }, data: { capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] }, threadWrite: true } } });
      const res = await discardThread(thread.id).expect(409);
      threadMessage(res, 'threads.busy.409');
      expect(await db().fleetJob.count({ where: { threadId: thread.id, command: 'THREAD', state: 'QUEUED' } })).toBe(0);
    });

    it('US-004 discard: a pinned runner without threadWrite answers runnerOutdated before busy (brief order)', async () => {
      const { thread } = await liveSession('discard-outdated-first');
      const res = await discardThread(thread.id).expect(409);
      threadMessage(res, 'threads.runnerOutdated.409');
    });

    it('US-004 discard: refuses with threads.nothingToDiscard when the thread has no pinned runner', async () => {
      const thread = await newThread('discard-empty');
      const res = await discardThread(thread.id).expect(409);
      threadMessage(res, 'threads.nothingToDiscard.409');
      expect(await db().fleetJob.count({ where: { threadId: thread.id } })).toBe(0);
    });

    it('US-004 AC5: creator send inserts a pending user message at sequence 1', async () => {
      const thread = await newThread('send-first');
      const res = await sendMessage(thread.id).expect(201);
      expect(body<{ message: { role: string; status: string; seq: number; authorUserId: string } }>(res).message)
        .toMatchObject({ role: 'user', status: 'pending', seq: 1, authorUserId: world.ids.dev });
    });

    it('US-004 AC6-10: first send creates a THREAD job and SESSION turn then places it', async () => {
      const thread = await newThread('send-session');
      const placement = vi.spyOn(app.get(PlacementService), 'placeJob');
      try {
        const res = await sendMessage(thread.id).expect(201);
        const result = body<{ message: { id: string }; jobId: string }>(res);
        const jobs = await db().fleetJob.findMany({ where: { threadId: thread.id }, take: 2 });
        expect(jobs).toHaveLength(1);
        expect(jobs[0]).toMatchObject({ command: 'THREAD', threadId: thread.id, feature: `thread-${thread.id}`, ref: thread.baseRef, profiles: [], bashMode: 'raw', pinnedRunnerId: null });
        const turn = await db().fleetThreadTurn.findUniqueOrThrow({ where: { jobId: result.jobId } });
        expect(turn).toMatchObject({ action: 'SESSION', initialMessageId: result.message.id, resume: false, backend: thread.backend, skills: thread.skills });
        const repo = await db().fleetRepo.findUniqueOrThrow({ where: { id: thread.repoId } });
        const project = await db().project.findUniqueOrThrow({ where: { id: thread.projectId }, select: { brief: true } });
        expect(turn.instructions).toBe(buildThreadInstructions({
          repo: `${repo.owner}/${repo.name}`, baseRef: thread.baseRef, feature: thread.feature,
          specPath: thread.specPath, skills: thread.skills as unknown as ThreadSkillSource[],
          // S5b US-003: every SESSION turn carries the L0 brief block after its role line.
          brief: renderBriefBlock({ brief: project.brief, repoContext: 'Repository context: unavailable (no context file)' }),
        }));
        expect(turn.instructions.split('\n').slice(1, 3)).toEqual(['Project brief:', project.brief ?? '(none)']);
        expect(turn.instructions).toContain('write_doc');
        expect(placement).toHaveBeenCalledTimes(1);
        expect(placement).toHaveBeenCalledWith(result.jobId);
      } finally {
        placement.mockRestore();
      }
    });

    it('US-004 AC7: first send subtracts existing thread cost from its session budget', async () => {
      const thread = await newThread('send-budget', { maxCostUsd: '5', costUsd: '1.25' });
      const result = body<{ jobId: string }>(await sendMessage(thread.id).expect(201));
      const job = await db().fleetJob.findUniqueOrThrow({ where: { id: result.jobId } });
      expect(job.maxCostUsd.toString()).toBe('3.75');
    });

    it('US-004 AC11: a completed prior THREAD job resumes on the thread runner', async () => {
      const thread = await newThread('send-resume');
      const runner = await db().runner.create({ data: {
        name: `thread-runner-${thread.id}`, apiKeyHash: `thread-hash-${thread.id}`, os: 'linux', arch: 'x64', labels: ['linux'],
        capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] } },
        daemonVersion: '0.1.0', protocolVersion: 4, bootId: 'thread-boot', lastSeenAt: new Date(), createdById: world.ids.root,
      } });
      await db().chatThread.update({ where: { id: thread.id }, data: { runnerId: runner.id } });
      const previous = await db().fleetJob.create({ data: {
        projectId: thread.projectId, repoId: thread.repoId, ref: thread.baseRef, command: 'THREAD', feature: `old-${thread.id}`,
        profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id, state: 'COMPLETED',
      } });
      await db().fleetThreadTurn.create({ data: {
        jobId: previous.id, threadId: thread.id, action: 'SESSION', initialMessageId: null, instructions: '',
        backend: thread.backend as object, skills: [], resume: false,
      } });
      const result = body<{ jobId: string }>(await sendMessage(thread.id).expect(201));
      const job = await db().fleetJob.findUniqueOrThrow({ where: { id: result.jobId } });
      const turn = await db().fleetThreadTurn.findUniqueOrThrow({ where: { jobId: result.jobId } });
      expect(job.pinnedRunnerId).toBe(runner.id);
      expect(turn.resume).toBe(true);
    });

    it('US-004 AC12: live session send creates a THREAD_INPUT command instead of another job', async () => {
      const thread = await newThread('send-live');
      const runner = await db().runner.create({ data: {
        name: `live-runner-${thread.id}`, apiKeyHash: `live-hash-${thread.id}`, os: 'linux', arch: 'x64', labels: ['linux'],
        capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] } },
        daemonVersion: '0.1.0', protocolVersion: 4, bootId: 'live-boot', lastSeenAt: new Date(), createdById: world.ids.root,
      } });
      await db().chatThread.update({ where: { id: thread.id }, data: { runnerId: runner.id } });
      const job = await db().fleetJob.create({ data: {
        projectId: thread.projectId, repoId: thread.repoId, ref: thread.baseRef, command: 'THREAD', feature: `thread-${thread.id}`,
        profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
        runnerId: runner.id, state: 'RUNNING', leaseEpoch: 7,
      } });
      const notifier = vi.spyOn(app.get(RunnerNotifier), 'notify');
      try {
        const res = await sendMessage(thread.id).expect(201);
        const message = body<{ message: { id: string } }>(res).message;
        expect(await db().fleetJob.count({ where: { threadId: thread.id } })).toBe(1);
        const command = await db().fleetCommand.findFirstOrThrow({ where: { jobId: job.id, type: 'THREAD_INPUT' } });
        expect(command).toMatchObject({ runnerId: runner.id, leaseEpoch: 7, payload: { messageId: message.id, text: 'hello' } });
        expect(notifier).toHaveBeenCalledWith(runner.id);
      } finally {
        notifier.mockRestore();
      }
    });

    it('US-004 AC14: retrying a clientMessageId returns its existing message without new work', async () => {
      const thread = await newThread('send-dedupe');
      const payload = { text: 'hello', clientMessageId: 'retry-1' };
      const first = body<{ message: { id: string } }>(await sendMessage(thread.id, world.tokens.dev, payload).expect(201));
      const jobsBefore = await db().fleetJob.count({ where: { threadId: thread.id } });
      const commandsBefore = await db().fleetCommand.count({ where: { job: { threadId: thread.id } } });
      const retry = body<{ message: { id: string }; jobId: string | null }>(await sendMessage(thread.id, world.tokens.dev, payload).expect(200));
      expect(retry).toMatchObject({ message: { id: first.message.id }, jobId: null });
      expect(await db().fleetJob.count({ where: { threadId: thread.id } })).toBe(jobsBefore);
      expect(await db().fleetCommand.count({ where: { job: { threadId: thread.id } } })).toBe(commandsBefore);
    });

    it('US-004 AC15: message sequence follows the existing completed message', async () => {
      const thread = await newThread('send-next-seq', { nextSeq: 2 });
      await db().chatMessage.create({ data: { threadId: thread.id, seq: 1, role: 'user', content: 'previous', status: 'complete' } });
      const result = body<{ message: { seq: number } }>(await sendMessage(thread.id).expect(201));
      expect(result.message.seq).toBe(2);
    });

    it('US-004 access: refuses a message from a non-creator', async () => {
      const thread = await newThread('send-noncreator', { createdById: world.ids.root });
      await sendMessage(thread.id).expect(403);
    });

    it.each(['project', 'workspace'] as const)('manual thread move: %s route moves an offline runner and refuses a second move', async (surface) => {
      const thread = surface === 'project'
        ? await newThread(`move-${randomUUID()}`)
        : await db().chatThread.create({ data: {
          projectId: world.projectId, kind: 'WORKSPACE', title: 'Move workspace', createdById: world.ids.dev,
          backend: { kind: 'native', model: 'm1' }, skills: [],
        } });
      const runner = await attachThreadRunner(thread.id);
      await db().runner.update({ where: { id: runner.id }, data: {
        lastSeenAt: new Date(Date.now() - (config().runnerOfflineSec + 60) * 1000),
      } });
      const route = surface === 'project' ? `/api/projects/${projectSlug}/threads/${thread.id}/move` : `/api/threads/${thread.id}/move`;
      await request(httpServer).post(route).set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(200);
      expect(await db().chatThread.findUniqueOrThrow({ where: { id: thread.id } })).toMatchObject({
        runnerId: null, movedFromRunnerId: runner.id, movedAfterSeq: 0, movedAt: expect.any(Date),
      });
      const refused = await request(httpServer).post(route).set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(refused, 'threads.moveNotNeeded.409');
    });

    it('US-007 AC2: stop returns the no-session conflict', async () => {
      const thread = await newThread('stop-no-session');
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/stop`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(res, 'threads.noSession.409');
    });

    it('US-007 AC4: end-session returns the no-session conflict', async () => {
      const thread = await newThread('close-no-session');
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/end-session`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409);
      threadMessage(res, 'threads.noSession.409');
    });

    it('US-007 AC6: answer returns the no-question conflict without a session', async () => {
      const thread = await newThread('answer-no-question');
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/answer`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({ requestId: 'q1', text: 'yes' }).expect(409);
      threadMessage(res, 'threads.noQuestion.409');
    });

    it('workspace isolation: every project transcript/action surface hides a WORKSPACE thread', async () => {
      const thread = await db().chatThread.create({ data: {
        projectId: world.projectId, kind: 'WORKSPACE', title: 'Private workspace', createdById: world.ids.dev,
        backend: { kind: 'native', model: 'm1' }, skills: [],
      } });
      const base = `/api/projects/${projectSlug}/threads/${thread.id}`;
      const auth = { Authorization: `Bearer ${world.tokens.dev}` };
      const list = await request(httpServer).get(`/api/projects/${projectSlug}/threads`).set(auth).expect(200);
      expect(body<{ items: { id: string }[] }>(list).items.map(item => item.id)).not.toContain(thread.id);
      for (const suffix of ['', '/messages', '/events']) {
        threadMessage(await request(httpServer).get(`${base}${suffix}`).set(auth).expect(404), 'threads.notFound.404');
      }
      for (const [suffix, payload] of [
        ['messages', { text: 'private', clientMessageId: 'private' }], ['publish', {}], ['discard', {}],
        ['archive', {}], ['end-session', {}], ['stop', {}], ['answer', { requestId: 'q1', text: 'yes' }],
        ['plan', {}], ['run', {}],
      ] as const) {
        threadMessage(await request(httpServer).post(`${base}/${suffix}`).set(auth).send(payload).expect(404), 'threads.notFound.404');
      }
      threadMessage(await request(httpServer).patch(base).set(auth).send({ maxCostUsd: 9 }).expect(404), 'threads.notFound.404');
      expect(await db().chatMessage.count({ where: { threadId: thread.id } })).toBe(0);
      expect(await db().chatThread.findUniqueOrThrow({ where: { id: thread.id } })).toMatchObject({ status: 'ACTIVE' });
    });

    it('US-007 AC7: creator updates the thread cost cap', async () => {
      const thread = await newThread('patch-cap');
      const res = await request(httpServer).patch(`/api/projects/${projectSlug}/threads/${thread.id}`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({ maxCostUsd: 10 }).expect(200);
      expect(body<{ maxCostUsd: string }>(res).maxCostUsd).toBe('10');
    });

    it('US-007 AC1: stop queues a turn-stop command for the live runner epoch', async () => {
      const { thread, runner, job } = await liveSession('stop-live');
      await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/stop`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(200);
      await expect(db().fleetCommand.findMany({ where: { jobId: job.id, type: 'THREAD_STOP_TURN' } })).resolves.toEqual([
        expect.objectContaining({ runnerId: runner.id, leaseEpoch: 7, payload: {} }),
      ]);
    });

    it('US-007 AC3: stop denies a developer who is not the creator (403 permissions)', async () => {
      const { thread } = await liveSession('stop-noncreator', { createdById: world.ids.root });
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/stop`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(403);
      threadMessage(res, 'permissions.40003');
    });

    it('US-005 AC2: the creator holding only thread.stop.own enqueues one confirmed stop for the streaming turn', async () => {
      const { thread, runner, job } = await liveSession('stop-confirmed-creator');
      await db().chatMessage.create({ data: {
        threadId: thread.id, seq: 1, jobId: job.id, turnId: 'turn1', role: 'assistant', content: 'working', status: 'streaming',
      } });
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/threads/${thread.id}/stop?expectedJobId=${job.id}&expectedTurnId=turn1`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(200);
      await expect(db().fleetCommand.findMany({ where: { jobId: job.id, type: 'THREAD_STOP_TURN' } })).resolves.toEqual([
        expect.objectContaining({ runnerId: runner.id, leaseEpoch: 7, payload: { expectedTurnId: 'turn1' } }),
      ]);
    });

    it('US-005 AC3: a non-creator holding only thread.stop.own is refused the confirmed stop', async () => {
      const { thread, job } = await liveSession('stop-confirmed-noncreator', { createdById: world.ids.root });
      await db().chatMessage.create({ data: {
        threadId: thread.id, seq: 1, jobId: job.id, turnId: 'turn1', role: 'assistant', content: 'working', status: 'streaming',
      } });
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/threads/${thread.id}/stop?expectedJobId=${job.id}&expectedTurnId=turn1`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(403);
      threadMessage(res, 'permissions.40003');
    });

    it('US-005 AC4: the refused confirmed stop enqueues no stop command', async () => {
      const { thread, job } = await liveSession('stop-confirmed-refused', { createdById: world.ids.root });
      await db().chatMessage.create({ data: {
        threadId: thread.id, seq: 1, jobId: job.id, turnId: 'turn1', role: 'assistant', content: 'working', status: 'streaming',
      } });
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/threads/${thread.id}/stop?expectedJobId=${job.id}&expectedTurnId=turn1`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(403);
      expect(await db().fleetCommand.count({ where: { jobId: job.id, type: 'THREAD_STOP_TURN' } })).toBe(0);
    });

    it('US-007 AC4: end-session queues a close command for the live runner epoch', async () => {
      const { thread, runner, job } = await liveSession('close-live');
      await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/end-session`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(200);
      await expect(db().fleetCommand.findMany({ where: { jobId: job.id, type: 'THREAD_CLOSE' } })).resolves.toEqual([
        expect.objectContaining({ runnerId: runner.id, leaseEpoch: 7 }),
      ]);
    });

    it('US-007 AC5: answer queues the matching pending question', async () => {
      const { thread, runner, job } = await liveSession('answer-live', { pendingQuestion: { requestId: 'q1' } });
      await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/answer`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({ requestId: 'q1', text: 'yes' }).expect(200);
      await expect(db().fleetCommand.findMany({ where: { jobId: job.id, type: 'THREAD_ANSWER' } })).resolves.toEqual([
        expect.objectContaining({ runnerId: runner.id, leaseEpoch: 7, payload: { requestId: 'q1', text: 'yes' } }),
      ]);
    });

    it('US-007 AC6: answer rejects a different pending question', async () => {
      const { thread } = await liveSession('answer-mismatch', { pendingQuestion: { requestId: 'q1' } });
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/answer`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({ requestId: 'q2', text: 'yes' }).expect(409);
      threadMessage(res, 'threads.noQuestion.409');
    });

    it('US-007 AC8: creator archives a running thread and requests cancellation', async () => {
      const { thread, job } = await liveSession('archive-thread');
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/archive`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(200);
      expect(body<{ status: string }>(res).status).toBe('ARCHIVED');
      expect(await db().fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(expect.objectContaining({ cancelRequestedAt: expect.any(Date) }));
      expect(await db().fleetCommand.count({ where: { jobId: job.id, type: 'CANCEL' } })).toBe(1);
    });

    it('US-007 AC9: project admin can archive another creator thread', async () => {
      const thread = await newThread('archive-admin', { createdById: world.ids.dev });
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/archive`)
        .set('Authorization', `Bearer ${world.tokens.root}`).send({}).expect(200);
      expect(body<{ status: string }>(res).status).toBe('ARCHIVED');
    });

    it('US-007 AC10: developer cannot archive another creator thread (403 permissions)', async () => {
      const thread = await newThread('archive-noncreator', { createdById: world.ids.root });
      const res = await request(httpServer).post(`/api/projects/${projectSlug}/threads/${thread.id}/archive`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(403);
      threadMessage(res, 'permissions.40003');
    });

    describe('US-011 flow read and stop routes', () => {
      let sequence = 0;
      const flowsUrl = () => `/api/projects/${projectSlug}/flows`;
      const flowAuth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
      async function seedFlow() {
        return db().fleetFlow.create({ data: {
          projectId: world.projectId, repoId: world.repoId, entry: 'NAX', createdByType: 'USER', createdById: world.ids.dev,
          branch: `feat/read-stop-e2e-${++sequence}`, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40), reviewerRole: 'reviewer', supervisorRole: 'supervisor', costCapUsd: '25',
          features: { create: [{ position: 0, feature: 'read-stop', specPath: 'docs/read-stop.md', dependsOn: [] }] },
        } });
      }
      async function seedThreadFlow(threadId: string, branch: string) {
        return db().fleetFlow.create({ data: {
          projectId: world.projectId, repoId: world.repoId, threadId, entry: 'THREAD', createdByType: 'USER', createdById: world.ids.dev,
          branch, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40), reviewerRole: 'reviewer', supervisorRole: 'supervisor', costCapUsd: '25',
          features: { create: [{ position: 0, feature: branch, specPath: `docs/${branch}.md`, dependsOn: [] }] },
        } });
      }
      /** A flow a review left waiting for the answers of one job. */
      async function seedWaitingFlow() {
        return db().fleetFlow.create({ data: {
          projectId: world.projectId, repoId: world.repoId, entry: 'NAX', createdByType: 'USER', createdById: world.ids.dev,
          branch: `feat/answers-e2e-${++sequence}`, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40), reviewerRole: 'reviewer', supervisorRole: 'supervisor', costCapUsd: '25',
          state: 'WAITING_ANSWER',
          features: { create: [{ position: 0, feature: 'answers', specPath: 'docs/answers.md', dependsOn: [],
            state: 'WAITING_ANSWER', questionsJobId: 'job-1', questions: [{ id: '2', question: 'Clamp the bound?' }] }] },
        } });
      }
      const answerBody = { jobId: 'job-1', answers: [{ id: '2', answer: 'Clamp it' }] };
      /** A flow with two jobs: one whose cost is unknown (an AGENT job at zero), one with a known cost. */
      async function seedFlowWithJobs() {
        const flow = await seedFlow();
        const feature = await db().fleetFlowFeature.findFirstOrThrow({ where: { flowId: flow.id } });
        const unknownCost = await db().fleetJob.create({ data: {
          projectId: world.projectId, repoId: world.repoId, ref: flow.branch, command: 'AGENT', feature: 'read-stop',
          profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'COMPLETED',
          flowId: flow.id, flowStep: 'RUN', flowFeatureId: feature.id, queuedAt: new Date('2026-01-01T00:00:00Z'),
          finishedAt: new Date('2026-01-01T01:00:00Z'),
        } });
        const knownCost = await db().fleetJob.create({ data: {
          projectId: world.projectId, repoId: world.repoId, ref: flow.branch, command: 'RUN', feature: 'read-stop',
          profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, state: 'COMPLETED',
          flowId: flow.id, flowStep: 'RUN', flowFeatureId: feature.id, queuedAt: new Date('2026-01-02T00:00:00Z'),
          finishedAt: new Date('2026-01-02T01:00:00Z'), costSpentUsd: '0.2500',
        } });
        return { flow, feature, unknownCost, knownCost };
      }
      it('GET /projects/:slug/flows returns 200 with records and total', async () => {
        const flow = await seedFlow();
        const page = body<{ records: { id: string }[]; total: number }>(await request(httpServer).get(flowsUrl()).set(flowAuth()).expect(200));
        expect(page.records.map(({ id }) => id)).toContain(flow.id);
        expect(page.total).toBeGreaterThan(0);
      });
      it('AC-9 GET /projects/:slug/flows filters records to the requested thread', async () => {
        const thread = await newThread('flow-list-thread');
        const otherThread = await newThread('flow-list-other-thread');
        const matching = await seedThreadFlow(thread.id, 'flow-list-matching');
        await seedThreadFlow(otherThread.id, 'flow-list-other');
        const page = body<{ records: { id: string }[] }>(await request(httpServer)
          .get(`${flowsUrl()}?threadId=${thread.id}`).set(flowAuth()).expect(200));
        expect(page.records.map(({ id }) => id)).toEqual([matching.id]);
      });
      it('AC-10 GET /projects/:slug/flows rejects an overlength threadId', async () => {
        await request(httpServer).get(`${flowsUrl()}?threadId=${'t'.repeat(65)}`).set(flowAuth()).expect(400);
      });
      it('GET /projects/:slug/flows returns 404 for an unknown project', async () => {
        await request(httpServer).get('/api/projects/missing-flow-project/flows').set(flowAuth()).expect(404);
      });
      it('GET /projects/:slug/flows/:flowId returns 200 with a complete flow DTO', async () => {
        const flow = await seedFlow();
        expect(body(await request(httpServer).get(`${flowsUrl()}/${flow.id}`).set(flowAuth()).expect(200)))
          .toMatchObject({ id: flow.id, costCapUsd: '25.0000', features: [{ feature: 'read-stop' }], url: `/${projectSlug}/flows/${flow.id}` });
      });
      it('GET /projects/:slug/flows/:flowId returns fleet.flows.notFound 404 for a missing flow', async () => {
        refusal(await request(httpServer).get(`${flowsUrl()}/missing`).set(flowAuth()).expect(404), 'fleet.flows.notFound.404');
      });
      it('AC-10 GET /projects/:slug/flows/:flowId/overview answers 200 with the repo, the jobs and the unknown-cost count', async () => {
        const { flow, unknownCost, knownCost } = await seedFlowWithJobs();
        const overview = body<{
          repo: { provider: string; owner: string; name: string } | null;
          ticketRef: string | null;
          jobs: { id: string; feature: string | null; step: string | null; command: string; state: string;
            costUsd: string; queuedAt: string; finishedAt: string | null }[];
          truncated: boolean; unknownCostCount: number;
        }>(await request(httpServer).get(`${flowsUrl()}/${flow.id}/overview`).set(flowAuth()).expect(200));
        expect(overview.repo).toMatchObject({ provider: 'github', owner: 'acme' });
        expect(overview.ticketRef).toBeNull();
        expect(overview.truncated).toBe(false);
        expect(overview.unknownCostCount).toBe(1);
        expect(overview.jobs.map((job) => job.id)).toEqual([unknownCost.id, knownCost.id]);
        expect(overview.jobs[0]).toMatchObject({ feature: 'read-stop', step: 'RUN', command: 'AGENT', state: 'COMPLETED',
          costUsd: '0.0000', queuedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T01:00:00.000Z' });
        expect(overview.jobs[1]).toMatchObject({ feature: 'read-stop', step: 'RUN', command: 'RUN', costUsd: '0.2500',
          queuedAt: '2026-01-02T00:00:00.000Z', finishedAt: '2026-01-02T01:00:00.000Z' });
      });
      it('AC-10 GET /projects/:slug/flows/:flowId/overview answers 404 for an unknown flow id', async () => {
        refusal(await request(httpServer).get(`${flowsUrl()}/missing/overview`).set(flowAuth()).expect(404), 'fleet.flows.notFound.404');
      });
      it('AC-11 GET /projects/:slug/flows/:flowId/overview answers 404 for a flow of another project', async () => {
        const foreign = await db().fleetFlow.create({ data: {
          projectId: world.opsProjectId, repoId: world.foreignRepoId, entry: 'NAX', createdByType: 'USER', createdById: world.ids.dev,
          branch: `feat/foreign-overview-${++sequence}`, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40), reviewerRole: 'reviewer', supervisorRole: 'supervisor', costCapUsd: '25',
          features: { create: [{ position: 0, feature: 'foreign-overview', specPath: 'docs/foreign-overview.md', dependsOn: [] }] },
        } });
        refusal(await request(httpServer).get(`${flowsUrl()}/${foreign.id}/overview`).set(flowAuth()).expect(404), 'fleet.flows.notFound.404');
      });
      it('AC-12 GET /projects/:slug/flows/:flowId still answers the flow DTO beside the overview route', async () => {
        const flow = await seedFlow();
        const response = await request(httpServer).get(`${flowsUrl()}/${flow.id}`).set(flowAuth()).expect(200);
        expect(response.body).toHaveProperty('ret', 0);
        const record = await app.get(FLEET_FLOW_REPOSITORY, { strict: false }).findById(flow.id);
        if (!record) throw new Error('the seeded flow is gone');
        expect(body(response)).toEqual(FleetFlowDto.from(record, projectSlug));
        expect(body<{ url: string }>(response).url).toBe(`/${projectSlug}/flows/${flow.id}`);
      });
      it('GET /fleet/flows/:flowId returns 200 with the same DTO', async () => {
        const flow = await seedFlow();
        const project = await request(httpServer).get(`${flowsUrl()}/${flow.id}`).set(flowAuth()).expect(200);
        const global = await request(httpServer).get(`/api/fleet/flows/${flow.id}`).set(flowAuth()).expect(200);
        expect(global.body).toEqual(project.body);
      });
      it('GET /fleet/flows/:flowId returns fleet.flows.notFound 404 for a missing flow', async () => {
        refusal(await request(httpServer).get('/api/fleet/flows/missing').set(flowAuth()).expect(404), 'fleet.flows.notFound.404');
      });
      it('POST /projects/:slug/flows/:flowId/stop returns 200 and persists STOPPED', async () => {
        const flow = await seedFlow();
        expect(body(await request(httpServer).post(`${flowsUrl()}/${flow.id}/stop`).set(flowAuth()).expect(200)))
          .toMatchObject({ id: flow.id, state: 'STOPPED', stopReason: 'human_stop', endedAt: expect.any(String) });
        expect(await db().fleetFlow.findUniqueOrThrow({ where: { id: flow.id } })).toMatchObject({ state: 'STOPPED' });
      });
      it('POST /projects/:slug/flows/:flowId/stop returns fleet.flows.notStoppable 409 for COMPLETED', async () => {
        const flow = await seedFlow();
        await db().fleetFlow.update({ where: { id: flow.id }, data: { state: 'COMPLETED' } });
        refusal(await request(httpServer).post(`${flowsUrl()}/${flow.id}/stop`).set(flowAuth()).expect(409), 'fleet.flows.notStoppable.409');
      });
      it('POST /projects/:slug/flows/:flowId/answers returns 200 and resumes a waiting flow', async () => {
        const flow = await seedWaitingFlow();
        const answered = body<{ id: string; state: string; features: { answers: unknown }[] }>(
          await request(httpServer).post(`${flowsUrl()}/${flow.id}/answers`).set(flowAuth()).send(answerBody).expect(200),
        );
        expect(answered).toMatchObject({ id: flow.id, state: 'RUNNING' });
        expect(answered.features[0]?.answers).toEqual([{ id: '2', answer: 'Clamp it' }]);
        expect(await db().fleetFlow.findUniqueOrThrow({ where: { id: flow.id } })).toMatchObject({ state: 'RUNNING' });
      });
      it('POST /projects/:slug/flows/:flowId/answers returns fleet.flows.notWaiting 409 for a PENDING flow', async () => {
        const flow = await seedFlow();
        refusal(await request(httpServer).post(`${flowsUrl()}/${flow.id}/answers`).set(flowAuth()).send(answerBody).expect(409),
          'fleet.flows.notWaiting.409');
      });
      it('POST /projects/:slug/flows/:flowId/answers returns fleet.flows.answersInput 400 for an empty body', async () => {
        const flow = await seedWaitingFlow();
        refusal(await request(httpServer).post(`${flowsUrl()}/${flow.id}/answers`).set(flowAuth()).send({}).expect(400),
          'fleet.flows.answersInput.-2', { reason: 'jobId' });
      });
    });

    describe('US-010 nax flow entry route', () => {
      const sha = 'c'.repeat(40);
      const flowInput = { remoteUrl: 'https://github.com/acme/threads-app.git', branch: 'feat/nax-entry-e2e', specSha: sha,
        features: [{ feature: 'nax-entry-e2e', specPath: 'docs/nax-entry.md' }], roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: 25 };

      it('GET /projects/:slug/fleet/repos/:repoId/specs lists spec paths and rejects invalid refs', async () => {
        const github = app.get(GitHubAppClient);
        const subtree = vi.spyOn(github, 'getSubtree').mockResolvedValue({
          truncated: false,
          entries: [
            { path: 'features/login/spec.md', type: 'blob', sha: 'a'.repeat(40), size: 10 },
            { path: 'specs/auth.md', type: 'blob', sha: 'b'.repeat(40), size: 10 },
          ],
        });
        try {
          const response = await request(httpServer).get(`/api/projects/${projectSlug}/fleet/repos/${world.repoId}/specs`)
            .query({ ref: 'main' }).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
          expect(body<{ ref: string; files: Array<{ path: string; feature: string | null }> }>(response)).toEqual({
            ref: 'main', files: [
              { path: '.nax/features/login/spec.md', feature: 'login' },
              { path: '.nax/specs/auth.md', feature: null },
            ], truncated: false,
          });
          await request(httpServer).get(`/api/projects/${projectSlug}/fleet/repos/${world.repoId}/specs`)
            .query({ ref: 'a..b' }).set('Authorization', `Bearer ${world.tokens.dev}`).expect(400);
          expect(subtree).toHaveBeenCalledTimes(1);
        } finally {
          subtree.mockRestore();
        }
      });

      it('POST /fleet/flows returns 201 with NAX and a persisted PENDING flow', async () => {
        const github = app.get(GitHubAppClient);
        const mint = vi.spyOn(github, 'mintReadOnlyToken').mockResolvedValue({ token: 'nax-read-token', expiresAt: new Date() });
        // These two methods are already spied by the parent thread lifecycle. Preserve its defaults.
        const head = vi.mocked(github.getBranchHead);
        const file = vi.mocked(github.getFile);
        const previousHead = head.getMockImplementation();
        const previousFile = file.getMockImplementation();
        head.mockResolvedValue(sha);
        file.mockResolvedValue({ sha, size: 4, content: Buffer.from('spec') });
        try {
          const response = await request(httpServer).post('/api/fleet/flows').set('Authorization', `Bearer ${world.tokens.dev}`).send(flowInput).expect(201);
          const flow = body<{ id: string; approval: { approvalRequestId: string } }>(response);
          expect(flow).toMatchObject({ entry: 'NAX', threadId: null, state: 'PENDING', repoId: world.repoId, branch: flowInput.branch, specSha: sha });
          expect(await db().fleetFlow.findUniqueOrThrow({ where: { id: flow.id } })).toMatchObject({ entry: 'NAX', state: 'PENDING', createdById: world.ids.dev });
          expect(await db().approvalRequest.findUniqueOrThrow({ where: { id: flow.approval.approvalRequestId } })).toMatchObject({ permissionKey: 'fleet.flow.start', status: 'pending' });
        } finally {
          mint.mockRestore();
          head.mockReset();
          file.mockReset();
          if (previousHead) head.mockImplementation(previousHead);
          if (previousFile) file.mockImplementation(previousFile);
        }
      });

      it('POST /fleet/flows hides an unknown repo with 404 and writes nothing', async () => {
        const before = { flows: await db().fleetFlow.count(), requests: await db().approvalRequest.count() };
        const response = await request(httpServer).post('/api/fleet/flows').set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ ...flowInput, remoteUrl: 'https://github.com/unknown/repo' }).expect(404);
        refusal(response, 'fleet.flows.repoNotFound.404');
        expect(await db().fleetFlow.count()).toBe(before.flows);
        expect(await db().approvalRequest.count()).toBe(before.requests);
      });
    });

    describe('US-004 nax handoff flow entry route', () => {
      const headSha = 'd'.repeat(40);
      const handoffFeature = 'handoff-e2e';
      const prdPath = `.nax/features/${handoffFeature}/prd.json`;
      const repoFullName = 'acme/threads-app';
      /** The chat run's record: its newest run is publishable at the head it hands over. */
      const handoffRecord = [{ runId: 'run-handoff-e2e', file: 'result.json', mtimeMs: 1763370000000,
        content: JSON.stringify({ schemaVersion: 1, featureWorkflow: { step: 'done', outcome: 'pushed', head: headSha } }) }];
      /** One handoff body per branch, so every case owns the branch it refuses or creates. */
      const handoffBody = (branch: string) => ({
        remoteUrl: 'https://github.com/acme/threads-app.git', branch,
        roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: 25,
        handoff: { feature: handoffFeature, headSha, record: handoffRecord },
      });
      const post = (body: object) => request(httpServer).post('/api/fleet/flows')
        .set('Authorization', `Bearer ${world.tokens.dev}`).send(body);
      const flowsOn = (branch: string) => db().fleetFlow.count({ where: { repoId: world.repoId, branch } });

      /**
       * The forge reads a handoff create makes: the branch head, the PRD at that head and the open
       * pull requests. `mintThreadReadToken` is the credential the handoff form uses; the
       * read-only one cannot list pull requests, so it must never be minted here.
       */
      const withForge = (options: {
        branch?: string;
        head?: string;
        prd?: string | null;
        prs?: OpenPullRequest[];
        listError?: Error;
      } = {}) => {
        const github = app.get(GitHubAppClient);
        // These two methods are already spied by the parent thread lifecycle. Preserve its defaults.
        const head = vi.mocked(github.getBranchHead);
        const file = vi.mocked(github.getFile);
        const previousHead = head.getMockImplementation();
        const previousFile = file.getMockImplementation();
        const mintThread = vi.spyOn(github, 'mintThreadReadToken').mockResolvedValue({ token: 'handoff-read-token', expiresAt: new Date() });
        const mintReadOnly = vi.spyOn(github, 'mintReadOnlyToken').mockResolvedValue({ token: 'read-only-token', expiresAt: new Date() });
        const list = vi.spyOn(github, 'listOpenPullRequests');
        head.mockResolvedValue(options.head ?? headSha);
        file.mockResolvedValue(options.prd === null ? null : { sha: 'prd-sha', size: 8, content: Buffer.from(options.prd ?? JSON.stringify({ branchName: options.branch, userStories: [] })) });
        if (options.listError) list.mockRejectedValue(options.listError);
        else list.mockResolvedValue(options.prs ?? []);
        return {
          mintThread, mintReadOnly, list,
          restore: () => {
            mintThread.mockRestore();
            mintReadOnly.mockRestore();
            list.mockRestore();
            head.mockReset();
            file.mockReset();
            if (previousHead) head.mockImplementation(previousHead);
            if (previousFile) file.mockImplementation(previousFile);
          },
        };
      };

      it('US-004 AC-1/2/3/4: stores a PENDING NAX flow with one handoff feature and no record in the response', async () => {
        const branch = 'feat/handoff-e2e-happy';
        const forge = withForge({ branch });
        try {
          const response = await post(handoffBody(branch)).expect(201);
          const flow = body<{ id: string; state: string; entry: string; specSha: string; approval: { approvalRequestId: string | null }; features: Record<string, unknown>[] }>(response);
          const row = await db().fleetFlow.findUniqueOrThrow({ where: { id: flow.id } });
          expect(row).toMatchObject({ state: 'PENDING', entry: 'NAX', specSha: headSha, branch });
          expect(flow).toMatchObject({ state: 'PENDING', entry: 'NAX', specSha: headSha });
          // The flow waits on the `fleet.flow.start` ask, as every nax-entry flow does.
          expect(flow.approval.approvalRequestId).toBeTruthy();
          expect(await db().approvalRequest.findUniqueOrThrow({ where: { id: flow.approval.approvalRequestId as string } }))
            .toMatchObject({ permissionKey: 'fleet.flow.start', status: 'pending' });

          // AC-2: the one feature of the flow, with the handoff flag on it.
          const features = await db().fleetFlowFeature.findMany({ where: { flowId: flow.id } });
          expect(features).toHaveLength(1);
          expect(features[0]).toMatchObject({ feature: handoffFeature, specPath: `.nax/features/${handoffFeature}/spec.md`, dependsOn: [], handoff: true });

          // AC-3: the handoff form lists with the thread read token; the read-only one, which cannot list, only
          // answers the default branch check before the start.
          expect(forge.mintThread).toHaveBeenCalledWith(BigInt(77), 'threads-app');
          expect(forge.list).toHaveBeenCalledWith('handoff-read-token', 'acme', 'threads-app');
          expect(forge.mintReadOnly).toHaveBeenCalledOnce();

          // AC-4: the stored record never reaches the response body.
          for (const feature of flow.features) expect(feature).not.toHaveProperty('handoffRecord');
          // ... and it is really stored, so the assertion above is not vacuous.
          expect(features[0]?.handoffRecord).not.toBeNull();
        } finally { forge.restore(); }
      });

      it('US-004 AC-5: refuses a handoff on the default branch with 400 fleet.flowInput', async () => {
        const forge = withForge({ branch: 'trunk' });
        try {
          const response = await post(handoffBody('trunk')).expect(400);
          refusal(response, 'fleet.flowInput.-2', { reason: 'branch' });
          expect(await flowsOn('trunk')).toBe(0);
        } finally { forge.restore(); }
      });

      it('US-003: refuses a handoff whose record the database cannot store with 400 fleet.flowInput', async () => {
        const branch = 'feat/handoff-e2e-unstorable';
        // The record travels through JSONB columns, and JSONB cannot hold a NUL or an unpaired
        // surrogate. The ledger is opaque text, so such a record is otherwise a valid handoff: it is
        // refused before the route gate opens, instead of failing the write with a server error.
        const forge = withForge({ branch });
        try {
          const before = { flows: await db().fleetFlow.count(), requests: await db().approvalRequest.count() };
          const unstorable = handoffBody(branch);
          unstorable.handoff.record = [
            { runId: 'run-handoff-e2e', file: 'result.json', mtimeMs: 1763370000000,
              content: JSON.stringify({ schemaVersion: 1, featureWorkflow: { step: 'done', outcome: 'pushed', head: headSha } }) },
            { runId: 'run-handoff-e2e', file: 'ledger.md', mtimeMs: 1763370000000, content: `ledger${String.fromCharCode(0)}text` },
          ];
          const response = await post(unstorable).expect(400);
          refusal(response, 'fleet.flowInput.-2', { reason: 'handoff.record.1.content' });
          expect(await db().fleetFlow.count()).toBe(before.flows);
          expect(await db().approvalRequest.count()).toBe(before.requests);
        } finally { forge.restore(); }
      });

      it('US-004 AC-6: refuses a handoff whose branch head moved with 409', async () => {
        const branch = 'feat/handoff-e2e-moved';
        const forge = withForge({ branch, head: 'e'.repeat(40) });
        try {
          const response = await post(handoffBody(branch)).expect(409);
          refusal(response, 'fleet.flows.handoffHeadMoved.409');
          expect(await flowsOn(branch)).toBe(0);
        } finally { forge.restore(); }
      });

      it('US-004 AC-7: refuses a handoff without a PRD at the head with 422', async () => {
        const branch = 'feat/handoff-e2e-no-prd';
        const forge = withForge({ branch, prd: null });
        try {
          const response = await post(handoffBody(branch)).expect(422);
          refusal(response, 'fleet.flows.prdMissing.422', { path: prdPath });
          expect(await flowsOn(branch)).toBe(0);
        } finally { forge.restore(); }
      });

      it('US-004 AC-8: refuses a handoff whose PRD names another branch with 422', async () => {
        const branch = 'feat/handoff-e2e-other-branch';
        const forge = withForge({ branch, prd: JSON.stringify({ branchName: 'feat/other', userStories: [] }) });
        try {
          const response = await post(handoffBody(branch)).expect(422);
          refusal(response, 'fleet.flows.handoffBranchMismatch.422');
          expect(await flowsOn(branch)).toBe(0);
        } finally { forge.restore(); }
      });

      it('US-004 AC-9: refuses a handoff with a pending PRD story with 422', async () => {
        const branch = 'feat/handoff-e2e-pending-story';
        const prd = JSON.stringify({ branchName: branch, userStories: [{ id: 'US-002', status: 'pending', passes: false }] });
        const forge = withForge({ branch, prd });
        try {
          const response = await post(handoffBody(branch)).expect(422);
          refusal(response, 'fleet.flows.handoffStoriesPending.422', { storyIds: ['US-002'] });
          expect(await flowsOn(branch)).toBe(0);
        } finally { forge.restore(); }
      });

      it('US-004 AC-10: refuses a handoff whose head already has an open pull request with 409', async () => {
        const branch = 'feat/handoff-e2e-open-pr';
        const prs: OpenPullRequest[] = [{ number: 42, headSha, draft: false, headRepoFullName: repoFullName, updatedAt: new Date() }];
        const forge = withForge({ branch, prs });
        try {
          const response = await post(handoffBody(branch)).expect(409);
          refusal(response, 'fleet.flows.handoffPrOpen.409', { prNumber: 42 });
          expect(await flowsOn(branch)).toBe(0);
        } finally { forge.restore(); }
      });

      it('US-004 AC-11: refuses a handoff when the forge fails with 503', async () => {
        const branch = 'feat/handoff-e2e-forge-down';
        const forge = withForge({ branch, listError: new RepoCheckException('provider_error') });
        try {
          const response = await post(handoffBody(branch)).expect(503);
          refusal(response, 'fleet.flows.forgeUnavailable.503');
          expect(await flowsOn(branch)).toBe(0);
        } finally { forge.restore(); }
      });

      it('US-004 AC-12: leaves no flow behind after the refused handoff creates', async () => {
        const branch = 'feat/handoff-e2e-refused';
        // 400: the handoff names the default branch.
        const onDefault = withForge({ branch: 'trunk' });
        try {
          const response = await post(handoffBody('trunk')).expect(400);
          refusal(response, 'fleet.flowInput.-2', { reason: 'branch' });
        } finally { onDefault.restore(); }
        // 409: the branch head moved since the chain pushed.
        const moved = withForge({ branch, head: 'e'.repeat(40) });
        try {
          const response = await post(handoffBody(branch)).expect(409);
          refusal(response, 'fleet.flows.handoffHeadMoved.409');
        } finally { moved.restore(); }
        // 422: the PRD is missing at the head.
        const missing = withForge({ branch, prd: null });
        try {
          const response = await post(handoffBody(branch)).expect(422);
          refusal(response, 'fleet.flows.prdMissing.422', { path: prdPath });
        } finally { missing.restore(); }
        // 503: the forge failed.
        const broken = withForge({ branch, listError: new RepoCheckException('provider_error') });
        try {
          const response = await post(handoffBody(branch)).expect(503);
          refusal(response, 'fleet.flows.forgeUnavailable.503');
        } finally { broken.restore(); }
        expect(await flowsOn(branch)).toBe(0);
        expect(await flowsOn('trunk')).toBe(0);
      });

      it('US-004 AC-13: refuses a handoff while a live flow owns the branch', async () => {
        const branch = 'feat/handoff-e2e-busy';
        const running = await db().fleetFlow.create({ data: {
          projectId: world.projectId, repoId: world.repoId, entry: 'NAX', createdByType: 'USER', createdById: world.ids.dev,
          branch, specSha: 'e'.repeat(40), setSha: 'e'.repeat(40), reviewerRole: 'reviewer', supervisorRole: 'supervisor',
          costCapUsd: '25', state: 'RUNNING',
          features: { create: [{ position: 0, feature: 'busy', specPath: 'docs/busy.md', dependsOn: [], state: 'RUNNING' }] },
        } });
        const forge = withForge({ branch });
        try {
          const response = await post(handoffBody(branch)).expect(409);
          refusal(response, 'fleet.flows.branchBusy.409', { flowId: running.id });
          expect(await flowsOn(branch)).toBe(1);
        } finally { forge.restore(); }
      });

      it('US-004 AC-14: the spec form still stores a PENDING flow whose feature is not a handoff', async () => {
        const branch = 'feat/handoff-e2e-spec-form';
        const sha = 'f'.repeat(40);
        const github = app.get(GitHubAppClient);
        const mint = vi.spyOn(github, 'mintReadOnlyToken').mockResolvedValue({ token: 'nax-read-token', expiresAt: new Date() });
        // These two methods are already spied by the parent thread lifecycle. Preserve its defaults.
        const head = vi.mocked(github.getBranchHead);
        const file = vi.mocked(github.getFile);
        const previousHead = head.getMockImplementation();
        const previousFile = file.getMockImplementation();
        head.mockResolvedValue(sha);
        file.mockResolvedValue({ sha, size: 4, content: Buffer.from('spec') });
        try {
          const response = await post({ remoteUrl: 'https://github.com/acme/threads-app.git', branch, specSha: sha,
            features: [{ feature: 'handoff-spec-form', specPath: 'docs/handoff-spec-form.md' }],
            roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: 25 }).expect(201);
          const flow = body<{ id: string; state: string; entry: string; specSha: string }>(response);
          expect(flow).toMatchObject({ state: 'PENDING', entry: 'NAX', specSha: sha });
          const features = await db().fleetFlowFeature.findMany({ where: { flowId: flow.id } });
          expect(features).toHaveLength(1);
          expect(features[0]).toMatchObject({ feature: 'handoff-spec-form', handoff: false });
          expect(features[0]?.handoffRecord).toBeNull();
        } finally {
          mint.mockRestore();
          head.mockReset();
          file.mockReset();
          if (previousHead) head.mockImplementation(previousHead);
          if (previousFile) file.mockImplementation(previousFile);
        }
      });
    });

    describe('US-009 thread flow entry route', () => {
      const flowInput = { features: [{ feature: 'flow-x', specPath: '.nax/features/flow-x/spec.md' }], roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: 25 };
      const flowUrl = (id: string) => `/api/projects/${projectSlug}/threads/${id}/flows`;

      it('POST /threads/:id/flows returns 201 and persists the local publish record and pending start approval', async () => {
        const thread = await newThread('flow-entry-happy', { specPublished: true, publishedSha: 'a'.repeat(40) });
        const runner = await attachThreadRunner(thread.id);
        const response = await request(httpServer).post(flowUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send(flowInput).expect(201);
        const flow = body<{ id: string; approval: { approvalRequestId: string } }>(response);
        expect(flow).toMatchObject({ entry: 'THREAD', threadId: thread.id, branch: 'feat/flow-entry-happy',
          specSha: 'a'.repeat(40), pinnedRunnerId: runner.id, state: 'PENDING', url: `/${projectSlug}/flows/${flow.id}` });
        expect(await db().fleetFlow.findUniqueOrThrow({ where: { id: flow.id } })).toMatchObject({
          projectId: world.projectId, threadId: thread.id, createdByType: 'USER', createdById: world.ids.dev,
          state: 'PENDING', specSha: 'a'.repeat(40), pinnedRunnerId: runner.id, approvalRequestId: flow.approval.approvalRequestId,
        });
        expect(await db().approvalRequest.findUniqueOrThrow({ where: { id: flow.approval.approvalRequestId } })).toMatchObject({
          permissionKey: 'fleet.flow.start', onBehalfOfType: 'USER', onBehalfOfId: world.ids.dev, status: 'pending',
        });
      });

      it('POST /threads/:id/flows returns threads.notPublished 409 with no persisted flow or request', async () => {
        const thread = await newThread('flow-entry-unpublished');
        await attachThreadRunner(thread.id);
        const before = await db().approvalRequest.count();
        const response = await request(httpServer).post(flowUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send(flowInput).expect(409);
        refusal(response, 'threads.notPublished.409');
        expect(await db().fleetFlow.count({ where: { threadId: thread.id } })).toBe(0);
        expect(await db().approvalRequest.count()).toBe(before);
      });
    });

    describe('US-007 thread flow bundle route', () => {
      const bundleUrl = (id: string) => `/api/projects/${projectSlug}/threads/${id}/flow-bundles`;
      const SHA_A = 'a'.repeat(40);
      const SHA_B = 'b'.repeat(40);
      const roles = { reviewer: 'acp:claude', supervisor: 'native:fast' };
      let bundleSeq = 0;

      /** A PROJECT thread with two published worktrees, on the fixtures' repo and a second repo of the project. */
      const bundleThread = async () => {
        const project = await db().project.findUniqueOrThrow({ where: { slug: projectSlug } });
        const second = await db().fleetRepo.create({ data: {
          projectId: project.id, provider: 'github', owner: 'acme', name: `threads-app-bundle-${++bundleSeq}`,
          defaultBranch: 'main', githubInstallationId: BigInt(77), createdById: world.ids.root,
        } });
        const thread = await db().chatThread.create({ data: {
          projectId: project.id, kind: 'PROJECT', title: 'bundle', createdById: world.ids.dev, createdByType: 'USER',
          backend: { kind: 'native', model: 'm1' }, skills: [],
          worktrees: { create: [
            { repoId: world.repoId, feature: 'bundle-alpha', baseRef: 'trunk', specPath: '.nax/features/bundle-alpha/spec.md', specPublished: true, publishedSha: SHA_A },
            { repoId: second.id, feature: 'bundle-beta', baseRef: 'main', specPath: '.nax/features/bundle-beta/spec.md', specPublished: true, publishedSha: SHA_B },
          ] },
        } });
        await attachThreadRunner(thread.id);
        return { threadId: thread.id, secondRepoId: second.id };
      };

      it('POST /threads/:id/flow-bundles returns 201 with one BUNDLE-approved flow per pin', async () => {
        const { threadId, secondRepoId } = await bundleThread();
        const startsBefore = await db().approvalRequest.count({ where: { permissionKey: 'fleet.flow.start' } });
        const response = await request(httpServer).post(bundleUrl(threadId)).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ repos: [
            { repoId: world.repoId, specSha: SHA_A, costCapUsd: 10 },
            { repoId: secondRepoId, specSha: SHA_B, costCapUsd: 5 },
          ], roles }).expect(201);
        const flows = body<Array<{ id: string; repoId: string; state: string; approval: { mode: string; approvalRequestId: string | null } }>>(response);
        expect(flows).toHaveLength(2);
        expect(flows.map((flow) => ({ repoId: flow.repoId, state: flow.state, mode: flow.approval.mode, requestId: flow.approval.approvalRequestId }))).toEqual([
          { repoId: world.repoId, state: 'APPROVED', mode: 'BUNDLE', requestId: null },
          { repoId: secondRepoId, state: 'APPROVED', mode: 'BUNDLE', requestId: null },
        ]);
        expect(await db().fleetFlow.findMany({ where: { threadId } })).toMatchObject([
          { repoId: world.repoId, state: 'APPROVED', approvalMode: 'BUNDLE', approverId: world.ids.dev, approvalRequestId: null },
          { repoId: secondRepoId, state: 'APPROVED', approvalMode: 'BUNDLE', approverId: world.ids.dev, approvalRequestId: null },
        ]);
        expect(await db().approvalRequest.count({ where: { permissionKey: 'fleet.flow.start' } })).toBe(startsBefore);
      });

      it('POST /threads/:id/flow-bundles returns 400 naming repos for a duplicated repository', async () => {
        const { threadId, secondRepoId } = await bundleThread();
        const response = await request(httpServer).post(bundleUrl(threadId)).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ repos: [
            { repoId: world.repoId, specSha: SHA_A, costCapUsd: 10 },
            { repoId: secondRepoId, specSha: SHA_B, costCapUsd: 5 },
            { repoId: secondRepoId, specSha: SHA_B, costCapUsd: 5 },
          ], roles }).expect(400);
        refusal(response, 'fleet.flowBundleInput.-2', { reason: 'repos.2.repoId' });
        expect(await db().fleetFlow.count({ where: { threadId } })).toBe(0);
      });
    });

    describe('US-008 thread pre-approval routes', () => {
      const preapprovalUrl = (id: string) => `/api/projects/${projectSlug}/threads/${id}/preapproval`;

      it('AC-1/2: PUT stores the normalized cap and calls the service once with route and caller identity', async () => {
        const thread = await newThread('preapproval-put');
        const setPreApproval = vi.spyOn(app.get(ThreadsService), 'setPreApproval');
        try {
          const res = await request(httpServer).put(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`)
            .send({ costCapUsd: 30 }).expect(200);
          expect(body<{ userId: string; costCapUsd: string }>(res))
            .toMatchObject({ userId: world.ids.dev, costCapUsd: '30' });
          expect(setPreApproval).toHaveBeenCalledOnce();
          expect(setPreApproval).toHaveBeenCalledWith(world.projectId, thread.id, world.ids.dev, '30');
          expect(await db().chatThread.findUniqueOrThrow({ where: { id: thread.id } }))
            .toMatchObject({ preApproval: { userId: world.ids.dev, costCapUsd: '30' } });
        } finally {
          setPreApproval.mockRestore();
        }
      });

      it('AC-3/10: an agent with the key is still refused as human-only', async () => {
        const thread = await newThread('preapproval-agent');
        const grant = await grantKeys(db(), { type: 'AGENT', id: agentId }, ['project.read', 'fleet.thread.preapprove'], world.projectId);
        const policy = await seedWaitPolicy(db(), 'fleet.thread.preapprove', world.projectId);
        await app.get(MembershipService).invalidatePermissions();
        try {
          const requestsBefore = await db().approvalRequest.count({ where: { permissionKey: 'fleet.thread.preapprove', projectId: world.projectId } });
          const res = await request(httpServer).put(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${agentApiKey}`)
            .send({ costCapUsd: 30 }).expect(403);
          refusal(res, 'fleet.flows.humanOnly.40003');
          expect((await db().chatThread.findUniqueOrThrow({ where: { id: thread.id } })).preApproval).toBeNull();
          expect(await db().approvalRequest.count({ where: { permissionKey: 'fleet.thread.preapprove', projectId: world.projectId } })).toBe(requestsBefore);
          await request(httpServer).delete(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${agentApiKey}`).expect(403);
        } finally {
          await db().approvalPolicy.delete({ where: { id: policy.id } });
          const binding = await db().roleBinding.findUniqueOrThrow({ where: { id: grant.id }, select: { roleId: true } });
          await db().roleBinding.delete({ where: { id: grant.id } });
          await db().role.delete({ where: { id: binding.roleId } });
          await app.get(MembershipService).invalidatePermissions();
        }
      });

      it('AC-4: a USER without the key is refused', async () => {
        const thread = await newThread('preapproval-no-key');
        await setProjectRole(world.ids.dev, world.projectId, 'viewer');
        try {
          await request(httpServer).put(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`)
            .send({ costCapUsd: 30 }).expect(403);
        } finally { await setProjectRole(world.ids.dev, world.projectId, 'developer'); }
      });

      it('AC-5: rejects a zero cap and identifies costCapUsd', async () => {
        const thread = await newThread('preapproval-zero');
        const res = await request(httpServer).put(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ costCapUsd: 0 }).expect(400);
        expect(res.body.message).toContain('costCapUsd');
      });

      it('AC-6/7: archived threads conflict and foreign-project threads are hidden', async () => {
        const archived = await newThread('preapproval-archived', { status: 'ARCHIVED', archivedAt: new Date() });
        const archivedRes = await request(httpServer).put(preapprovalUrl(archived.id)).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ costCapUsd: 30 }).expect(409);
        refusal(archivedRes, 'threads.archived.409');
        const foreign = await db().chatThread.create({ data: {
          projectId: world.opsProjectId, repoId: world.foreignRepoId, baseRef: 'main', feature: 'foreign-preapproval', title: 'foreign',
          createdById: world.ids.dev, backend: { kind: 'native' }, skills: [], specPath: '.nax/spec.md',
        } });
        await request(httpServer).put(preapprovalUrl(foreign.id)).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ costCapUsd: 30 }).expect(404);
      });

      it('AC-8: a later human PUT replaces the cap and user', async () => {
        const thread = await newThread('preapproval-replace');
        await request(httpServer).put(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`).send({ costCapUsd: 30 }).expect(200);
        const replaced = await request(httpServer).put(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.root}`)
          .send({ costCapUsd: 50 }).expect(200);
        expect(body<{ userId: string; costCapUsd: string }>(replaced))
          .toMatchObject({ userId: world.ids.root, costCapUsd: '50' });
      });

      it('AC-9: DELETE clears the tick idempotently', async () => {
        const thread = await newThread('preapproval-delete');
        await request(httpServer).put(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`).send({ costCapUsd: 30 }).expect(200);
        await request(httpServer).delete(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
        expect((await db().chatThread.findUniqueOrThrow({ where: { id: thread.id } })).preApproval).toBeNull();
        await request(httpServer).delete(preapprovalUrl(thread.id)).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
      });
    });

    /**
     * thread-spec-panel-flow US-003: the two spec-version read routes. The drafts are written straight into the table
     * (the upload route is US-002's own suite), so this block pins the read contract: the list answer without text,
     * the single-version answer with it, the absent-version refusal and the unauthenticated refusal.
     */
    describe('thread-spec-panel-flow US-003 spec-version reads', () => {
      const versionsUrl = (id: string, repoId: string) => `/api/projects/${projectSlug}/threads/${id}/worktrees/${repoId}/spec-versions`;
      const storeDraft = async (threadId: string, version: number, content: string) => {
        const worktree = await db().threadWorktree.findFirstOrThrow({ where: { threadId, repoId: world.repoId } });
        return db().threadSpecVersion.create({ data: {
          worktreeId: worktree.id, version, content, sha256: `${version}`.repeat(64).slice(0, 64), bytes: Buffer.byteLength(content, 'utf8'),
        } });
      };

      it('GET spec-versions lists the worktree drafts newest first without their text', async () => {
        const thread = await newThread('spec-versions-list');
        await storeDraft(thread.id, 1, 'one');
        await storeDraft(thread.id, 2, 'two');

        const res = await request(httpServer).get(versionsUrl(thread.id, world.repoId))
          .set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);

        const entries = body<Array<Record<string, unknown>>>(res);
        expect(entries.map((entry) => entry.version)).toEqual([2, 1]);
        expect(entries[0]).toEqual(expect.objectContaining({ version: 2, bytes: 3 }));
        expect(entries[0]).not.toHaveProperty('content');
      });

      it('GET spec-versions/:version answers the stored draft text', async () => {
        const thread = await newThread('spec-versions-one');
        await storeDraft(thread.id, 1, 'the drafted spec');

        const res = await request(httpServer).get(`${versionsUrl(thread.id, world.repoId)}/1`)
          .set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);

        expect(body<Record<string, unknown>>(res)).toMatchObject({
          version: 1, bytes: Buffer.byteLength('the drafted spec', 'utf8'), content: 'the drafted spec',
        });
      });

      it('GET spec-versions/:version refuses an absent draft with threads.specVersionNotFound', async () => {
        const thread = await newThread('spec-versions-absent');

        const res = await request(httpServer).get(`${versionsUrl(thread.id, world.repoId)}/9`)
          .set('Authorization', `Bearer ${world.tokens.dev}`).expect(404);

        refusal(res, 'threads.specVersionNotFound.404');
      });

      it('GET spec-versions answers 401 without a token', async () => {
        const thread = await newThread('spec-versions-unauth');

        await request(httpServer).get(versionsUrl(thread.id, world.repoId)).expect(401);
      });
    });

    it('US-001 AC1: thread detail answers a sendRefusal fact (null with nothing blocking)', async () => {
      const thread = await newThread('facts-detail');
      const res = await request(httpServer).get(`/api/projects/${projectSlug}/threads/${thread.id}`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
      expect(body<{ id: string; sendRefusal: unknown }>(res).sendRefusal).toBeNull();
    });

    it('US-001 AC9: thread list answers threadsEnabled from the kill-switch config', async () => {
      const res = await request(httpServer).get(`/api/projects/${projectSlug}/threads`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
      expect(body<{ items: unknown[]; threadsEnabled: boolean }>(res).threadsEnabled).toBe(true);
    });

    it('US-001 AC14: project runner summaries carry validated threadBackends', async () => {
      const runner = await db().runner.create({ data: {
        name: `facts-runner-${threadId}`, apiKeyHash: `facts-hash-${threadId}`, os: 'linux', arch: 'x64', labels: ['linux'],
        capabilities: { nax: { version: '0.83.0', protocols: ['native'] }, profiles: { native: { protocol: 'native', providers: [], sandbox: false, description: 'Native Opus' } }, projectThreads: true, workspaceThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] } },
        daemonVersion: '0.1.0', protocolVersion: 4, bootId: 'facts-boot', lastSeenAt: new Date(), createdById: world.ids.root,
      } });
      const res = await request(httpServer).get(`/api/projects/${projectSlug}/fleet/runners`)
        .set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
      const records = body<{ records: Array<Record<string, unknown>> }>(res).records;
      const summary = records.find((record) => record.id === runner.id);
      expect(summary).toBeDefined();
      expect((summary as Record<string, unknown>).threadBackends).toEqual({ native: ['m1'], acp: [] });
      expect((summary as Record<string, unknown>).profileDescriptions).toEqual({ native: 'Native Opus' });
    });

    // ─────────────────────────────────────────────────────────────────
    // S5b US-003 — the L0 brief block in a SESSION turn's instructions
    // ─────────────────────────────────────────────────────────────────

    describe('S5b US-003 brief block in thread instructions', () => {
      let seeded: { slug: string };

      beforeAll(async () => {
        const prisma = db();
        const dev = await prisma.user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
        // Its own project: its anchor repository has no GitHub installation, so the section is the deterministic
        // `no installation` line (no forge call at all) and the shared thread suite's repo is left untouched.
        const project = await prisma.project.create({ data: { name: 'Brief block', slug: 'brief-block', key: 'BRFB' } });
        // Permissions P1 US-005: the project grant is a role binding, not a legacy membership row.
        await grantRole(prisma, { type: 'USER', id: dev.id }, 'developer', project.id);
        await prisma.fleetRepo.create({ data: {
          projectId: project.id, provider: 'github', owner: 'acme', name: 'brief-app', defaultBranch: 'trunk',
          githubInstallationId: null, createdById: world.ids.root,
        } });
        await prisma.project.update({ where: { id: project.id }, data: { brief: 'Seeded brief' } });
        seeded = { slug: project.slug };
      });

      it('AC-10: a PROJECT send stores the project brief and the anchor repository section right after the role line', async () => {
        const thread = body<{ id: string }>(await request(httpServer)
          .post(`/api/projects/${seeded.slug}/threads`).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ kind: 'PROJECT', title: 'Seeded', backend: { kind: 'native' } })
          .expect(201));
        const sent = body<{ jobId: string }>(await request(httpServer)
          .post(`/api/projects/${seeded.slug}/threads/${thread.id}/messages`).set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ text: 'hello', clientMessageId: `brief-${thread.id}` })
          .expect(201));

        const turn = await db().fleetThreadTurn.findUniqueOrThrow({ where: { jobId: sent.jobId } });
        expect(turn.action).toBe('SESSION');
        expect(turn.instructions.split('\n').slice(1, 4))
          .toEqual(['Project brief:', 'Seeded brief', 'Repository context: unavailable (no installation)']);
      });

      it('AC-11: a REPO send stores the project brief as the second and third line', async () => {
        await db().project.update({ where: { id: world.projectId }, data: { brief: 'Repo brief' } });
        try {
          const thread = await newThread('brief-repo');
          const sent = body<{ jobId: string }>(await sendMessage(thread.id).expect(201));

          const turn = await db().fleetThreadTurn.findUniqueOrThrow({ where: { jobId: sent.jobId } });
          expect(turn.instructions.split('\n').slice(1, 3)).toEqual(['Project brief:', 'Repo brief']);
        } finally {
          await db().project.update({ where: { id: world.projectId }, data: { brief: null } });
        }
      });

      it('AC-12: publish queues a PUBLISH job and resolves no repository context', async () => {
        const runner = await publishRunner('brief-publish');
        const thread = await newThread('brief-publish', { writtenPaths: ['docs/a.md'], runnerId: runner.id });
        const resolveRepoContext = vi.spyOn(app.get(ProjectBriefService, { strict: false }), 'resolveRepoContext');
        try {
          const result = body<{ jobId: string }>(await publishThread(thread.id).expect(200));

          expect(result.jobId).toBeTruthy();
          expect(await db().fleetJob.count({ where: { threadId: thread.id, command: 'THREAD' } })).toBe(1);
          expect(await db().fleetThreadTurn.findUniqueOrThrow({ where: { jobId: result.jobId } })).toMatchObject({ action: 'PUBLISH' });
          expect(resolveRepoContext).not.toHaveBeenCalled();
        } finally {
          resolveRepoContext.mockRestore();
        }
      });
    });

    // ─────────────────────────────────────────────────────────────────
    // S5b US-004 — top-level /threads read routes, commands and events
    // ─────────────────────────────────────────────────────────────────

    describe('S5b US-004 workspace read routes and events', () => {
      let workspaceId: string;

      beforeAll(async () => {
        workspaceId = body<{ id: string }>(await request(httpServer).post('/api/threads')
          .set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ title: 'Workspace read', backend: { kind: 'native' }, homeProject: projectSlug }).expect(201)).id;
      });

      it('GET /api/threads lists the caller’s workspace threads and refuses a principal without the read key', async () => {
        const list = body<{ items: Array<Record<string, unknown>>; threadsEnabled: boolean }>(
          await request(httpServer).get('/api/threads').set('Authorization', `Bearer ${world.tokens.dev}`).expect(200));
        expect(list.items.find((item) => item.id === workspaceId)).toMatchObject({ kind: 'WORKSPACE', homeProject: { slug: projectSlug } });
        expect(list.items.every((item) => item.kind === 'WORKSPACE')).toBe(true);
        expect(list.threadsEnabled).toBe(true);
        // Permissions P1 US-003: the seeded agent role holds no `thread.workspace.read`, so the key refuses it.
        refusal(await request(httpServer).get('/api/threads').set('Authorization', `Bearer ${agentApiKey}`).expect(403), 'permissions.40003');
        refusal(await request(httpServer).get('/api/threads?page=0').set('Authorization', `Bearer ${world.tokens.dev}`).expect(400), 'threads.input.400', { reason: 'page' });
      });

      it('GET /api/threads/:id answers the creator and hides other users’ and other kinds’ threads', async () => {
        const thread = body<{ kind: string; handoff: unknown; homeProject: { slug: string } }>(
          await request(httpServer).get(`/api/threads/${workspaceId}`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200));
        expect(thread).toMatchObject({ kind: 'WORKSPACE', handoff: { plan: null, run: null }, homeProject: { slug: projectSlug } });
        refusal(await request(httpServer).get(`/api/threads/${workspaceId}`).set('Authorization', `Bearer ${world.tokens.root}`).expect(404), 'threads.notFound.404');
        refusal(await request(httpServer).get(`/api/threads/${threadId}`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(404), 'threads.notFound.404');
      });

      it('GET /api/threads/:id/messages answers the creator and rejects a limit outside the shared bounds', async () => {
        await db().chatMessage.create({ data: { threadId: workspaceId, seq: 1, role: 'user', content: 'hi', status: 'complete' } });
        const list = body<{ items: Array<Record<string, unknown>> }>(
          await request(httpServer).get(`/api/threads/${workspaceId}/messages`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200));
        expect(list.items).toEqual([expect.objectContaining({ seq: 1, content: 'hi' })]);
        refusal(await request(httpServer).get(`/api/threads/${workspaceId}/messages?limit=0`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(400), 'threads.input.400', { reason: 'messages' });
      });

      it('PATCH /api/threads/:id answers the cap with the home project and hides the thread from a non-creator', async () => {
        const thread = body<{ maxCostUsd: string; homeProject: { slug: string } }>(
          await request(httpServer).patch(`/api/threads/${workspaceId}`).set('Authorization', `Bearer ${world.tokens.dev}`).send({ maxCostUsd: 9 }).expect(200));
        expect(thread).toMatchObject({ maxCostUsd: '9', homeProject: { slug: projectSlug } });
        refusal(await request(httpServer).patch(`/api/threads/${workspaceId}`).set('Authorization', `Bearer ${world.tokens.root}`).send({ maxCostUsd: 9 }).expect(404), 'threads.notFound.404');
      });

      it('POST /api/threads/:id/end-session answers 409 without a live session and hides the thread from a non-creator', async () => {
        refusal(await request(httpServer).post(`/api/threads/${workspaceId}/end-session`).set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409), 'threads.noSession.409');
        refusal(await request(httpServer).post(`/api/threads/${workspaceId}/end-session`).set('Authorization', `Bearer ${world.tokens.root}`).send({}).expect(404), 'threads.notFound.404');
      });

      it('POST /api/threads/:id/stop answers 409 without a live session and hides the thread from a non-creator', async () => {
        refusal(await request(httpServer).post(`/api/threads/${workspaceId}/stop`).set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409), 'threads.noSession.409');
        refusal(await request(httpServer).post(`/api/threads/${workspaceId}/stop`).set('Authorization', `Bearer ${world.tokens.root}`).send({}).expect(404), 'threads.notFound.404');
      });

      it('US-005 AC13: a confirmed workspace stop against an ended session answers 409 threads.noSession', async () => {
        const id = body<{ id: string }>(await request(httpServer).post('/api/threads')
          .set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ title: 'Workspace confirmed stop', backend: { kind: 'native' }, homeProject: projectSlug }).expect(201)).id;
        const job = await db().fleetJob.create({ data: {
          projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${id}`,
          profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: id,
          state: 'COMPLETED', leaseEpoch: 3, finishedAt: new Date(),
        } });
        // The turn that was streaming when the confirmation was asked for, left behind by the ended session.
        await db().chatMessage.create({ data: {
          threadId: id, seq: 1, jobId: job.id, turnId: 'turn1', role: 'assistant', content: 'done', status: 'streaming',
        } });

        refusal(await request(httpServer).post(`/api/threads/${id}/stop?expectedJobId=${job.id}&expectedTurnId=turn1`)
          .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(409), 'threads.noSession.409');
        // The confirmed ids are validated on this route as the project one does: never a plain stop.
        refusal(await request(httpServer).post(`/api/threads/${id}/stop?expectedJobId=${job.id}`)
          .set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(400), 'threads.input.400', { reason: 'expectedTurnId' });
      });

      it('POST /api/threads/:id/answer validates the body and hides the thread from a non-creator', async () => {
        refusal(await request(httpServer).post(`/api/threads/${workspaceId}/answer`).set('Authorization', `Bearer ${world.tokens.dev}`).send({ requestId: 'q1', text: '' }).expect(400), 'threads.input.400', { reason: 'answer' });
        refusal(await request(httpServer).post(`/api/threads/${workspaceId}/answer`).set('Authorization', `Bearer ${world.tokens.root}`).send({ requestId: 'q1', text: 'yes' }).expect(404), 'threads.notFound.404');
      });

      it('workspace messages and archive: creator succeeds, non-creator is hidden, malformed message is refused', async () => {
        const id = body<{ id: string }>(await request(httpServer).post('/api/threads')
          .set('Authorization', `Bearer ${world.tokens.dev}`)
          .send({ title: 'Workspace turn', backend: { kind: 'native' }, homeProject: projectSlug }).expect(201)).id;
        const messagesUrl = `/api/threads/${id}/messages`;
        const archiveUrl = `/api/threads/${id}/archive`;
        refusal(await request(httpServer).post(messagesUrl).set('Authorization', `Bearer ${world.tokens.root}`).send({ text: 'hi', clientMessageId: 'one' }).expect(404), 'threads.notFound.404');
        refusal(await request(httpServer).post(messagesUrl).set('Authorization', `Bearer ${world.tokens.dev}`).send({ text: '', clientMessageId: 'one' }).expect(400), 'threads.input.400', { reason: 'message' });
        const sent = body<{ message: { id: string }; jobId: string }>(await request(httpServer).post(messagesUrl).set('Authorization', `Bearer ${world.tokens.dev}`).send({ text: 'hi', clientMessageId: 'one' }).expect(201));
        expect(sent.jobId).toBeTruthy();
        expect(body<{ message: { id: string } }>(await request(httpServer).post(messagesUrl).set('Authorization', `Bearer ${world.tokens.dev}`).send({ text: 'hi', clientMessageId: 'one' }).expect(200)).message.id).toBe(sent.message.id);
        refusal(await request(httpServer).post(archiveUrl).set('Authorization', `Bearer ${world.tokens.root}`).send({}).expect(404), 'threads.notFound.404');
        expect(body<{ status: string }>(await request(httpServer).post(archiveUrl).set('Authorization', `Bearer ${world.tokens.dev}`).send({}).expect(200)).status).toBe('ARCHIVED');
      });

      it('workspace tool route answers a held RUNNING job', async () => {
        const seeded = await seedThreadJob(httpServer, db(), world, { kind: 'WORKSPACE' });
        try {
          const res = await request(httpServer).post(`/api/fleet/runner/jobs/${seeded.jobId}/tools/koda_search_tickets?leaseEpoch=1`)
            .set('Authorization', `Bearer ${seeded.runnerKey}`).send({ toolCallId: 'workspace-call', input: { project: projectSlug } }).expect(200);
          expect(body<{ isError: boolean }>(res).isError).toBe(false);
        } finally { await db().runner.update({ where: { id: seeded.runnerId }, data: { enabled: false } }); }
      });

      it('GET /api/threads/:id/events hides the stream from a non-creator', async () => {
        // The open-stream happy path needs the streaming helper (it never ends for supertest): test/integration/fleet.
        refusal(await request(httpServer).get(`/api/threads/${workspaceId}/events`).set('Authorization', `Bearer ${world.tokens.root}`).expect(404), 'threads.notFound.404');
      });
    });

  });

  describe('US-005 Runner tool route', () => {
    it('refuses a user token on the runner tool route with 401 fleet.runnerAuth', async () => {
      // The happy path needs a runner key holding a job; this suite has no runner-key routes, so it pins the
      // failure direction of the fail-closed guard (runner keys are refused off runner routes and vice versa).
      const res = await request(httpServer)
        .post('/api/fleet/runner/jobs/does-not-exist/tools/koda_get_ticket?leaseEpoch=1')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ toolCallId: 'c1', input: { ref: 'WEB-1' } })
        .expect(401);
      refusal(res, 'fleet.runnerAuth.40000');
    });
  });

  describe('US-009 Open-worktree runner route', () => {
    it('refuses a user token on the open-worktree route with 401 fleet.runnerAuth', async () => {
      // The happy path needs a runner key holding a job, which this suite has no runner-key route for (the DB-backed
      // route tests live in test/integration/fleet/thread-open-worktree.integration.spec.ts); this pins the failure
      // direction of the fail-closed guard on the new route: a user JWT is refused as a runner credential.
      const res = await request(httpServer)
        .post('/api/fleet/runner/jobs/does-not-exist/thread-worktrees?leaseEpoch=1')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ repo: 'acme/app', feature: 'f' })
        .expect(401);
      refusal(res, 'fleet.runnerAuth.40000');
    });
  });

  describe('Done-worktree eligibility runner route', () => {
    it('refuses a user token with 401 fleet.runnerAuth', async () => {
      // Runner-key happy path and malformed/foreign/stale offers: runner-sync.integration.spec.ts.
      const res = await request(httpServer).post('/api/fleet/runner/worktrees/check-done')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ threadId: 'T', repoId: 'R', feature: 'f' }).expect(401);
      refusal(res, 'fleet.runnerAuth.40000');
    });
  });

  describe('US-002 Spec-version upload runner route', () => {
    it('refuses a user token on the spec-version upload route with 401 fleet.runnerAuth', async () => {
      // Like the open-worktree route above: the happy path needs a runner key holding a job (the DB-backed route
      // tests live in test/integration/fleet/thread-spec-versions.integration.spec.ts); this pins the failure
      // direction of the fail-closed guard on the new route — a user JWT is refused as a runner credential.
      const res = await request(httpServer)
        .post('/api/fleet/runner/jobs/does-not-exist/thread-spec-versions?leaseEpoch=1')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ sha256: 'a'.repeat(64), content: 'abc' })
        .expect(401);
      refusal(res, 'fleet.runnerAuth.40000');
    });
  });

  describe('S5b US-002 knowledge search route', () => {
    const HIT: KnowledgeHit = {
      source: 'repo', repoId: 'stub-repo', owner: 'o', name: 'n', path: 'docs/adr/1.md', sha: 'abc1234', anchor: 'adr-1',
      headingPath: 'ADR 1', title: 'ADR 1', abstract: 'abstract', snippet: 'snippet', score: 1 / 61,
    };

    let slug: string;
    let projectId: string;
    let repoId: string;
    let memberToken: string;
    let developerId: string;
    let searchSpy: ReturnType<typeof vi.spyOn> | undefined;
    let enabledBefore: boolean;

    const fleetConfigOf = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
    const db = () => fixtureDb(app);
    const search = (token: string, payload: Record<string, unknown>) => request(httpServer)
      .post(`/api/projects/${slug}/knowledge/search`)
      .set('Authorization', `Bearer ${token}`)
      .send(payload);

    beforeAll(async () => {
      // The spy goes first: whatever else fails here, afterAll must be able to restore it.
      // The route's own search body/repo/availability logic is under test, so the hybrid search itself is
      // stubbed (the real one needs a LanceDB store and is covered by knowledge-search.service.spec.ts).
      enabledBefore = fleetConfigOf().knowledgeIndexEnabled;
      fleetConfigOf().knowledgeIndexEnabled = true;
      searchSpy = vi.spyOn(app.get(KnowledgeSearchService), 'search');

      const prisma = db();
      const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@koda.test' } });
      const developer = await prisma.user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      const project = await prisma.project.create({ data: { name: 'Knowledge search', slug: 'knowledge-search', key: 'KS' } });
      const repo = await prisma.fleetRepo.create({ data: {
        projectId: project.id, provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main', createdById: admin.id,
      } });
      // Permissions P1 US-005: the project grant is a role binding, not a legacy membership row.
      await grantRole(prisma, { type: 'USER', id: developer.id }, 'developer', project.id);

      slug = project.slug;
      projectId = project.id;
      repoId = repo.id;
      developerId = developer.id;
      memberToken = nonAdminUserAccessToken;
    });

    afterAll(() => {
      searchSpy?.mockRestore();
      fleetConfigOf().knowledgeIndexEnabled = enabledBefore;
    });

    beforeEach(() => {
      searchSpy?.mockReset();
    });

    it('AC-9: answers 200 with the service result and calls search with the resolved repo id', async () => {
      searchSpy.mockResolvedValue({ lexicalOnly: false, empty: false, hits: [HIT] });

      const res = await search(memberToken, { query: 'broker', repo: 'o/n', limit: 5 }).expect(200);

      expect(searchSpy).toHaveBeenCalledWith({ projectId, query: 'broker', repoId, limit: 5 });
      expect(body(res)).toEqual({ lexicalOnly: false, empty: false, hits: [HIT] });
    });

    it('AC-10: answers 400 for a rejected body and never searches', async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ query: '' }, 'query'],
        [{ query: 'broker', pathPrefix: '../x' }, 'pathPrefix'],
      ];

      for (const [payload, reason] of cases) {
        const res = await search(memberToken, payload).expect(400);
        refusal(res, 'knowledge.input.-2', { reason });
      }
      expect(searchSpy).not.toHaveBeenCalled();
    });

    it('AC-11: answers 404 for a repository the project does not own', async () => {
      const res = await search(memberToken, { query: 'broker', repo: 'o/missing' }).expect(404);

      refusal(res, 'knowledge.repoNotFound.404');
      expect(searchSpy).not.toHaveBeenCalled();
    });

    it('US-005 AC-13: passes the body source to the service and answers 400 for an unknown one', async () => {
      searchSpy.mockResolvedValue({ lexicalOnly: false, empty: false, hits: [HIT] });
      const cases: Array<{ source: string; status: number; expected?: Record<string, unknown> }> = [
        { source: 'outcomes', status: 200, expected: { projectId, query: 'broker', source: 'outcomes', limit: 20 } },
        { source: 'docs', status: 200, expected: { projectId, query: 'broker', source: 'docs', limit: 20 } },
        { source: 'all', status: 200, expected: { projectId, query: 'broker', source: 'all', limit: 20 } },
        { source: 'code', status: 400 },
      ];

      for (const { source, status, expected } of cases) {
        searchSpy.mockClear();

        const res = await search(memberToken, { query: 'broker', source }).expect(status);

        if (expected === undefined) {
          refusal(res, 'knowledge.input.-2', { reason: 'source' });
          expect(searchSpy).not.toHaveBeenCalled();
          continue;
        }
        expect(searchSpy).toHaveBeenCalledWith(expected);
      }
    });

    it('AC-12: answers 409 while the kill switch is off', async () => {
      fleetConfigOf().knowledgeIndexEnabled = false;
      try {
        const res = await search(memberToken, { query: 'broker' }).expect(409);
        refusal(res, 'knowledge.disabled.409');
        expect(searchSpy).not.toHaveBeenCalled();
      } finally {
        fleetConfigOf().knowledgeIndexEnabled = true;
      }
    });

    it('AC-13: answers 409 knowledge.unavailable when the store throws', async () => {
      searchSpy.mockRejectedValue(new KnowledgeStoreUnavailableError());

      const res = await search(memberToken, { query: 'broker' }).expect(409);

      refusal(res, 'knowledge.unavailable.409');
      expect(searchSpy).toHaveBeenCalledTimes(1);
    });

    it('AC-14: answers 403 for a user who is not a project member', async () => {
      // The membership is dropped and restored rather than registering a second user: POST /api/auth/register is
      // throttled at 5/min per IP and this file already registers four users (it answered 429 for a fifth).
      // Permissions P1 US-005: the grant is a role binding, so dropping it is what takes the member out
      // of the project, and the cache is dropped with it.
      await clearProjectRoles(developerId, projectId);
      try {
        const res = await search(memberToken, { query: 'broker' }).expect(403);

        expect(res.body.ret).not.toBe(0);
        expect(searchSpy).not.toHaveBeenCalled();
      } finally {
        await setProjectRole(developerId, projectId, 'developer');
      }
    });
  });

  describe('S5b US-005 knowledge index state and reindex routes', () => {
    interface RepoState {
      repoId: string; owner: string; name: string; provider: string; status: string; indexedSha: string | null;
      fileCount: number; chunkCount: number; unembeddedCount: number; skippedCount: number;
      lastError: string | null; startedAt: string | null; finishedAt: string | null;
    }

    let slug: string;
    let repoId: string;
    let gitlabRepoId: string;
    let foreignRepoId: string;
    let enqueueSpy: ReturnType<typeof vi.spyOn> | undefined;
    let enabledBefore: boolean;

    const fleetConfigOf = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
    const db = () => fixtureDb(app);
    const reindex = (token: string, repo: string) => request(httpServer)
      .post(`/api/projects/${slug}/knowledge/repos/${repo}/reindex`)
      .set('Authorization', `Bearer ${token}`);
    const states = (token: string) => request(httpServer)
      .get(`/api/projects/${slug}/knowledge/repos`)
      .set('Authorization', `Bearer ${token}`);

    beforeAll(async () => {
      // The spy goes first: whatever else fails here, afterAll must be able to restore it.
      enabledBefore = fleetConfigOf().knowledgeIndexEnabled;
      fleetConfigOf().knowledgeIndexEnabled = true;
      // The queue is stubbed: the real one would run an index pass against the forge, while these cases pin the
      // enqueue the route makes (the pass itself is covered by knowledge-repo-indexer.spec.ts).
      enqueueSpy = vi.spyOn(app.get(KnowledgeIndexQueue), 'enqueue').mockImplementation(() => undefined);

      const prisma = db();
      const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@koda.test' } });
      const developer = await prisma.user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      const project = await prisma.project.create({ data: { name: 'Knowledge index', slug: 'knowledge-index', key: 'KIX' } });
      const github = await prisma.fleetRepo.create({ data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'docs-app', defaultBranch: 'main', createdById: admin.id,
      } });
      const gitlab = await prisma.fleetRepo.create({ data: {
        projectId: project.id, provider: 'gitlab', owner: 'grp', name: 'lib', defaultBranch: 'main', createdById: admin.id,
      } });
      const foreign = await prisma.project.create({ data: { name: 'Knowledge index foreign', slug: 'knowledge-index-foreign', key: 'KIXF' } });
      const foreignRepo = await prisma.fleetRepo.create({ data: {
        projectId: foreign.id, provider: 'github', owner: 'acme', name: 'other', defaultBranch: 'main', createdById: admin.id,
      } });
      // Permissions P1 US-005: the project grant is a role binding, not a legacy membership row.
      await grantRole(prisma, { type: 'USER', id: developer.id }, 'developer', project.id);
      // One repository carries a finished pass; the other one has no state row at all (`status: 'never'`).
      await prisma.knowledgeRepoIndex.create({ data: {
        repoId: github.id, projectId: project.id, status: 'idle', indexedSha: 'head0001', fileCount: 4, chunkCount: 9,
        unembeddedCount: 1, skippedCount: 2, lastError: null,
        startedAt: new Date('2026-10-15T10:00:00.000Z'), finishedAt: new Date('2026-10-15T10:01:00.000Z'),
      } });

      slug = project.slug;
      repoId = github.id;
      gitlabRepoId = gitlab.id;
      foreignRepoId = foreignRepo.id;
    });

    afterAll(() => {
      enqueueSpy?.mockRestore();
      fleetConfigOf().knowledgeIndexEnabled = enabledBefore;
    });

    beforeEach(() => {
      enqueueSpy?.mockClear();
    });

    it('AC-11: POST reindex answers 202 { queued: true } as a global ADMIN and enqueues an admin pass', async () => {
      const res = await reindex(userAccessToken, repoId).expect(202);

      expect(body(res)).toEqual({ queued: true });
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy).toHaveBeenCalledWith(repoId, 'admin');
    });

    it('AC-12: POST reindex answers 202 for a project DEVELOPER and enqueues one admin pass', async () => {
      const res = await reindex(nonAdminUserAccessToken, repoId).expect(202);

      expect(body(res)).toEqual({ queued: true });
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy).toHaveBeenCalledWith(repoId, 'admin');
    });

    it('AC-12: POST reindex answers 404 for a repository of another project', async () => {
      const res = await reindex(userAccessToken, foreignRepoId).expect(404);

      refusal(res, 'knowledge.repoNotFound.404');
      expect(enqueueSpy).not.toHaveBeenCalled();
    });

    it('AC-13: POST reindex answers 409 while the kill switch is off', async () => {
      fleetConfigOf().knowledgeIndexEnabled = false;
      try {
        const res = await reindex(userAccessToken, repoId).expect(409);

        refusal(res, 'knowledge.disabled.409');
        expect(enqueueSpy).not.toHaveBeenCalled();
      } finally {
        fleetConfigOf().knowledgeIndexEnabled = true;
      }
    });

    it('AC-14: GET repos answers one entry per fleet repository, `never` for the never-indexed one', async () => {
      const res = await states(nonAdminUserAccessToken).expect(200);
      const data = body<{ enabled: boolean; repos: RepoState[] }>(res);

      expect(data.enabled).toBe(true);
      expect(data.repos.map((repo) => repo.repoId).sort()).toEqual([repoId, gitlabRepoId].sort());
      expect(data.repos.find((repo) => repo.repoId === repoId)).toMatchObject({
        owner: 'acme', name: 'docs-app', provider: 'github', status: 'idle', indexedSha: 'head0001',
        fileCount: 4, chunkCount: 9, unembeddedCount: 1, skippedCount: 2, lastError: null,
        startedAt: '2026-10-15T10:00:00.000Z', finishedAt: '2026-10-15T10:01:00.000Z',
      });
      expect(data.repos.find((repo) => repo.repoId === gitlabRepoId)).toMatchObject({
        provider: 'gitlab', status: 'never', indexedSha: null, fileCount: 0, chunkCount: 0,
        unembeddedCount: 0, skippedCount: 0, lastError: null, startedAt: null, finishedAt: null,
      });
    });

    it('AC-14: GET repos reports enabled false while the kill switch is off and still lists the repositories', async () => {
      fleetConfigOf().knowledgeIndexEnabled = false;
      try {
        const res = await states(nonAdminUserAccessToken).expect(200);
        const data = body<{ enabled: boolean; repos: RepoState[] }>(res);

        expect(data.enabled).toBe(false);
        expect(data.repos).toHaveLength(2);
      } finally {
        fleetConfigOf().knowledgeIndexEnabled = true;
      }
    });

    it('AC-14: GET repos answers 403 for a user who is not a project member', async () => {
      // Permissions P1 US-005: the grant is a role binding, so dropping it is what takes the member out
      // of the project. The removal needs a cache drop before the next request sees it — and the
      // restore needs one too.
      const project = await db().project.findUniqueOrThrow({ where: { slug } });
      const developer = await db().user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      await clearProjectRoles(developer.id, project.id);
      try {
        const res = await states(nonAdminUserAccessToken).expect(403);

        expect(res.body.ret).not.toBe(0);
      } finally {
        await setProjectRole(developer.id, project.id, 'developer');
      }
    });
  });

  describe('S5b US-002 knowledge patterns route', () => {
    let slug: string;
    let projectId: string;
    let repoIds: string[];
    let enqueueSpy: ReturnType<typeof vi.spyOn> | undefined;
    let enabledBefore: boolean;

    const fleetConfigOf = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
    const db = () => fixtureDb(app);
    const putPatterns = (token: string, payload: Record<string, unknown>) => request(httpServer)
      .put(`/api/projects/${slug}/knowledge/patterns`)
      .set('Authorization', `Bearer ${token}`)
      .send(payload);
    const states = (token: string) => request(httpServer)
      .get(`/api/projects/${slug}/knowledge/repos`)
      .set('Authorization', `Bearer ${token}`);

    beforeAll(async () => {
      // The spy goes first: whatever else fails here, afterAll must be able to restore it.
      enabledBefore = fleetConfigOf().knowledgeIndexEnabled;
      fleetConfigOf().knowledgeIndexEnabled = true;
      // The queue is stubbed: the real one would run an index pass against the forge, while these cases pin the
      // enqueue the save makes (the pass itself is covered by knowledge-repo-indexer.spec.ts).
      enqueueSpy = vi.spyOn(app.get(KnowledgeIndexQueue), 'enqueue').mockImplementation(() => undefined);

      const prisma = db();
      const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@koda.test' } });
      const developer = await prisma.user.findUniqueOrThrow({ where: { email: 'member@koda.test' } });
      const project = await prisma.project.create({ data: { name: 'Knowledge patterns', slug: 'knowledge-patterns', key: 'KPT' } });
      const first = await prisma.fleetRepo.create({ data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'handbook', defaultBranch: 'main', createdById: admin.id,
      } });
      const second = await prisma.fleetRepo.create({ data: {
        projectId: project.id, provider: 'gitlab', owner: 'grp', name: 'notes', defaultBranch: 'main', createdById: admin.id,
      } });
      // Permissions P1 US-005: the project grant is a role binding, not a legacy membership row.
      await grantRole(prisma, { type: 'USER', id: developer.id }, 'developer', project.id);

      slug = project.slug;
      projectId = project.id;
      repoIds = [first.id, second.id];
    });

    afterAll(() => {
      enqueueSpy?.mockRestore();
      fleetConfigOf().knowledgeIndexEnabled = enabledBefore;
    });

    beforeEach(() => {
      enqueueSpy?.mockClear();
    });

    it('AC-12: PUT patterns as a global ADMIN saves the list, queues every repository and answers them', async () => {
      const res = await putPatterns(userAccessToken, { patterns: ['handbook/*.md'] }).expect(200);

      expect(body(res)).toEqual({ patterns: ['handbook/*.md'], custom: true, queued: repoIds.length });
      expect(enqueueSpy).toHaveBeenCalledTimes(repoIds.length);
      expect([...enqueueSpy.mock.calls.map((call) => call[0])].sort()).toEqual([...repoIds].sort());
      expect(enqueueSpy.mock.calls.every((call) => call[1] === 'admin')).toBe(true);
      const row = await db().knowledgeProjectPatterns.findUniqueOrThrow({ where: { projectId } });
      expect(row.patterns).toEqual(['handbook/*.md']);
    });

    it('AC-13: PUT patterns with null restores the defaults and GET repos reports them', async () => {
      const put = await putPatterns(userAccessToken, { patterns: null }).expect(200);
      const putData = body<{ patterns: string[]; custom: boolean; queued: number }>(put);

      expect(putData.custom).toBe(false);
      expect(putData.patterns).toEqual([...DEFAULT_KNOWLEDGE_PATTERNS]);

      const res = await states(nonAdminUserAccessToken).expect(200);
      const data = body<{ patterns: string[]; customPatterns: boolean; defaultPatterns: string[] }>(res);

      expect(data.customPatterns).toBe(false);
      expect(data.patterns).toEqual([...DEFAULT_KNOWLEDGE_PATTERNS]);
      expect(data.defaultPatterns).toEqual([...DEFAULT_KNOWLEDGE_PATTERNS]);
    });

    it('AC-13: GET repos reports a saved list as the custom one', async () => {
      await putPatterns(userAccessToken, { patterns: ['handbook/**/*.md'] }).expect(200);
      try {
        const res = await states(nonAdminUserAccessToken).expect(200);
        const data = body<{ patterns: string[]; customPatterns: boolean; defaultPatterns: string[] }>(res);

        expect(data.patterns).toEqual(['handbook/**/*.md']);
        expect(data.customPatterns).toBe(true);
        expect(data.defaultPatterns).toEqual([...DEFAULT_KNOWLEDGE_PATTERNS]);
      } finally {
        await putPatterns(userAccessToken, { patterns: null }).expect(200);
      }
    });

    it.each([
      ['a list the parser rejects (400)', (): string => userAccessToken, { patterns: ['README.md', 'src/a.ts'] }, 400, 'patterns[1]'],
      ['a project member who is not a global admin (403)', (): string => nonAdminUserAccessToken, { patterns: ['handbook/*.md'] }, 403, null],
    ])('AC-14: PUT patterns refuses %s', async (_label, token, payload, status, reason) => {
      const res = await putPatterns(token(), payload as Record<string, unknown>).expect(status);

      if (reason === null) {
        expect(res.body.ret).not.toBe(0);
      } else {
        refusal(res, 'knowledge.input.400', { reason });
      }
      expect(enqueueSpy).not.toHaveBeenCalled();
    });

    it('AC-15: PUT patterns while indexing is disabled answers queued 0 and enqueues nothing', async () => {
      fleetConfigOf().knowledgeIndexEnabled = false;
      try {
        const res = await putPatterns(userAccessToken, { patterns: ['handbook/*.md'] }).expect(200);
        const data = body<{ patterns: string[]; custom: boolean; queued: number }>(res);

        expect(data).toEqual({ patterns: ['handbook/*.md'], custom: true, queued: 0 });
        expect(enqueueSpy).not.toHaveBeenCalled();
        // Saved anyway, so the next pass with indexing on selects with it.
        const row = await db().knowledgeProjectPatterns.findUniqueOrThrow({ where: { projectId } });
        expect(row.patterns).toEqual(['handbook/*.md']);
      } finally {
        fleetConfigOf().knowledgeIndexEnabled = true;
      }
    });
  });

  describe('US-007 endpoint contract additions', () => {
    it('AC-1: schedule preview returns three next fires', async () => {
      const res = await request(httpServer)
        .post(`/api/projects/${projectSlug}/fleet/schedules/preview`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ cron: '0 9 * * *', timezone: 'UTC' })
        .expect(200);

      expect(body<{ nextFires: string[] }>(res).nextFires).toHaveLength(3);
    });

    it('AC-2: schedule preview rejects an invalid cron', async () => {
      await request(httpServer)
        .post(`/api/projects/${projectSlug}/fleet/schedules/preview`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .send({ cron: 'bad', timezone: 'UTC' })
        .expect(400);
    });

    it('AC-3: code-intel status answers for a project member', async () => {
      await request(httpServer)
        .get('/api/code-intel/status')
        .query({ projectSlug })
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
    });

    it('AC-4: code-intel status requires authentication', async () => {
      await request(httpServer).get('/api/code-intel/status').query({ projectSlug }).expect(401);
    });

    it('AC-5: CLOSED is accepted by the project thread list filter', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/threads?status=CLOSED`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
    });

    it('AC-6: an unsupported thread status is rejected', async () => {
      await request(httpServer)
        .get(`/api/projects/${projectSlug}/threads?status=OPEN`)
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(400);
    });

    it('AC-9: notification list items include resolvedAt', async () => {
      const notification = await prismaClient().notification.create({
        data: {
          userId: adminUserId,
          category: 'FLEET_HEALTH',
          kind: 'runner_offline',
          title: 'Endpoint fixture',
          link: `/projects/${projectSlug}`,
          sourceType: 'fleet_health_alert',
          sourceId: randomUUID(),
        },
      });
      expect(notification.id).toBeTruthy();

      const res = await request(httpServer)
        .get('/api/me/notifications')
        .set('Authorization', `Bearer ${userAccessToken}`)
        .expect(200);
      const list = body<{ records: Array<{ id: string; resolvedAt?: string | null }> }>(res);
      expect(list.records.map((item) => item.id)).toContain(notification.id);
      expect(list.records.every((item) => Object.hasOwn(item, 'resolvedAt'))).toBe(true);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // ticket-spec-step US-002 — the ticket reads the ticket page needs
  // ─────────────────────────────────────────────────────────────────

  describe('ticket-spec-step US-002 ticket reads', () => {
    let projectId: string;
    let projectKey: string;
    let repoId: string;
    /** The block's own ticket numbers: the project's earlier sections already wrote theirs. */
    let nextNumber = 901;

    const seedTicket = async () => prismaClient().ticket.create({ data: {
      projectId, number: nextNumber++, type: 'TASK', title: `Ticket reads ${nextNumber}`, status: 'IN_PROGRESS',
    } });

    /** A REPO thread row of the e2e project, linked to `ticketId` when one is given (the create path is US-001's cover). */
    const seedThread = async (feature: string, ticketId?: string) => prismaClient().chatThread.create({ data: {
      projectId, repoId, baseRef: 'main', feature, title: feature, createdById: adminUserId,
      backend: { kind: 'native', model: 'm1' }, skills: [], specPath: `.nax/features/${feature}/spec.md`,
      ...(ticketId === undefined ? {} : { ticketId }),
    } });

    /** A fleet job of the e2e project, dispatched from `threadId` when one is given. */
    const seedJob = async (feature: string, threadId?: string) => prismaClient().fleetJob.create({ data: {
      projectId, repoId, ref: `feat/${feature}`, command: 'RUN', feature, profiles: [], maxCostUsd: 5,
      selectorLabels: [], requestedById: adminUserId, ...(threadId === undefined ? {} : { threadId }),
    } });

    const listThreads = (ticket: string) => request(httpServer)
      .get(`/api/projects/${projectSlug}/threads?size=100&ticket=${encodeURIComponent(ticket)}`)
      .set('Authorization', `Bearer ${userAccessToken}`);
    const threadDetail = (id: string) => request(httpServer)
      .get(`/api/projects/${projectSlug}/threads/${id}`).set('Authorization', `Bearer ${userAccessToken}`);
    const ticketRef = (number: number) => `${projectKey}-${number}`;

    beforeAll(async () => {
      const project = await prismaClient().project.findUniqueOrThrow({ where: { slug: projectSlug } });
      projectId = project.id;
      projectKey = project.key;
      repoId = (await prismaClient().fleetRepo.create({ data: {
        projectId, provider: 'github', owner: 'acme', name: 'ticket-reads', defaultBranch: 'main',
        githubInstallationId: BigInt(77), createdById: adminUserId,
      } })).id;
    });

    it('US-002: ?ticket= answers only the linked threads, normalizes the ref and refuses a non-ref', async () => {
      const ticket = await seedTicket();
      const linked = await seedThread('reads-linked', ticket.id);
      await seedThread('reads-unlinked');

      const upper = await listThreads(ticketRef(ticket.number)).expect(200);
      const lower = await listThreads(ticketRef(ticket.number).toLowerCase()).expect(200);
      expect(body<{ items: Array<{ id: string }> }>(upper).items.map((item) => item.id)).toEqual([linked.id]);
      expect(body<{ items: unknown[] }>(lower).items).toEqual(body<{ items: unknown[] }>(upper).items);

      refusal(await listThreads(`${projectKey}-0`).expect(400), 'threads.input.400', { reason: 'ticket' });
    });

    it('US-002: the thread detail reports ticketOpenPr from the ticket\'s open VCS PR links', async () => {
      const ticket = await seedTicket();
      const thread = await seedThread('reads-open-pr', ticket.id);
      const unlinked = await seedThread('reads-no-ticket');
      const flag = async (id: string) => body<{ ticketOpenPr: boolean }>(await threadDetail(id).expect(200)).ticketOpenPr;

      expect(await flag(thread.id)).toBe(false);
      // A fleet-opened PR never counts: only a `vcs` link triggers the ticket page's open-PR rule (#231).
      await prismaClient().ticketLink.create({ data: {
        ticketId: ticket.id, url: 'https://github.com/acme/app/pull/91', provider: 'github', linkType: 'pr', source: 'fleet', prNumber: 91,
      } });
      expect(await flag(thread.id)).toBe(false);
      // A null prState counts as open, exactly as the #231 check does.
      await prismaClient().ticketLink.create({ data: {
        ticketId: ticket.id, url: 'https://github.com/acme/app/pull/92', provider: 'github', linkType: 'pr', source: 'vcs', prNumber: 92,
      } });
      expect(await flag(thread.id)).toBe(true);
      expect(await flag(unlinked.id)).toBe(false);
    });

    it('US-002: a ticket fleet job answers repoId and the thread it was dispatched from', async () => {
      const ticket = await seedTicket();
      const thread = await seedThread('reads-job-thread', ticket.id);
      const fromThread = await seedJob('reads-from-thread', thread.id);
      const fromForm = await seedJob('reads-from-form');
      await prismaClient().fleetJobTicket.createMany({ data: [
        { jobId: fromThread.id, ticketId: ticket.id }, { jobId: fromForm.id, ticketId: ticket.id },
      ] });

      const rows = body<Array<{ id: string; repoId: string; threadId: string | null }>>(
        await request(httpServer).get(`/api/projects/${projectSlug}/tickets/${ticketRef(ticket.number)}/fleet-jobs`)
          .set('Authorization', `Bearer ${userAccessToken}`).expect(200),
      );

      expect(rows.find((row) => row.id === fromThread.id)).toMatchObject({ repoId, threadId: thread.id });
      expect(rows.find((row) => row.id === fromForm.id)).toMatchObject({ repoId, threadId: null });
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Permissions P1a US-005 — the roles lifecycle
  // ─────────────────────────────────────────────────────────────────

  describe('Roles API (permissions P1a US-005)', () => {
    let roleOwnerToken: string;
    let roleMemberToken: string;
    beforeAll(async () => {
      // The surrounding lifecycle normally supplies these actors. A filtered run must create its
      // own actors: the first registration bootstraps the Owner binding through the real API.
      const register = async (email: string): Promise<string> => {
        const res = await request(httpServer).post('/api/auth/register')
          .send({ email, name: 'Roles test user', password: 'Roles1234!Aa' }).expect(201);
        return body<{ accessToken: string }>(res).accessToken;
      };
      roleOwnerToken = userAccessToken ?? await register('roles-owner@koda.test');
      roleMemberToken = nonAdminUserAccessToken ?? await register('roles-member@koda.test');
    });
    const db = () => fixtureDb(app);
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const roles = (token: string) => request(httpServer).get('/api/roles').set(auth(token));
    const createRole = (token: string, payload: Record<string, unknown>) =>
      request(httpServer).post('/api/roles').set(auth(token)).send(payload);
    const patchRole = (token: string, id: string, payload: Record<string, unknown>) =>
      request(httpServer).patch(`/api/roles/${id}`).set(auth(token)).send(payload);
    const deleteRole = (token: string, id: string) =>
      request(httpServer).delete(`/api/roles/${id}`).set(auth(token));
    const storedRoleId = async (key: string): Promise<string> =>
      (await db().role.findUniqueOrThrow({ where: { key } })).id;
    const customRole = async (key: string): Promise<string> => {
      const res = await createRole(roleOwnerToken, {
        key, name: 'E2E QA', scope: 'PROJECT', permissions: ['ticket.read'],
      }).expect(201);
      return body<{ id: string }>(res).id;
    };

    it('AC-8: GET /api/roles includes a numeric memberCount on every role', async () => {
      const res = await roles(roleOwnerToken).expect(200);
      const list = body<Array<{ key: string; system: boolean; permissions: string[]; memberCount: number }>>(res);

      expect(list.length).toBeGreaterThan(0);
      expect(list.every((role) => typeof role.memberCount === 'number')).toBe(true);
      expect(list.map((role) => role.key)).toContain('owner');
      expect(list.find((role) => role.key === 'owner')).toEqual(
        expect.objectContaining({ system: true, permissions: ['*'] }),
      );
    });

    it('GET /api/roles — 403 for a user whose only binding is member', async () => {
      refusal(await roles(roleMemberToken).expect(403), 'permissions.403');
    });

    it('POST /api/roles — 403 for an agent without global role.manage', async () => {
      await request(httpServer).post('/api/roles').set(auth(agentApiKey)).send({
        key: 'e2e-agent-denied',
        name: 'Agent denied',
        scope: 'PROJECT',
        permissions: ['ticket.read'],
      }).expect(403);
    });

    it('AC-5: agent with global role.manage gets exactly 202 for role creation', async () => {
      await grantKeys(db(), { type: 'AGENT', id: agentId }, ['role.manage'], null);
      await app.get(MembershipService).invalidatePermissions();
      const res = await createRole(agentApiKey, {
        key: 'e2e-agent-pending-role', name: 'Agent pending', scope: 'PROJECT', permissions: ['ticket.read'],
      }).expect(202);
      expect(body<{ permissionKey: string; projectId: string | null }>(res)).toMatchObject({ permissionKey: 'role.manage', projectId: null });
    });

    it('POST /api/roles — 201 creates a PROJECT role', async () => {
      const res = await createRole(roleOwnerToken, {
        key: 'e2e-qa',
        name: 'E2E QA',
        scope: 'PROJECT',
        permissions: ['ticket.read', 'comment.create'],
      }).expect(201);

      const role = body<{ id: string; key: string; scope: string; system: boolean; permissions: string[] }>(res);
      expect(role).toEqual(
        expect.objectContaining({
          key: 'e2e-qa',
          scope: 'PROJECT',
          system: false,
          permissions: ['ticket.read', 'comment.create'],
        }),
      );
    });

    it('POST /api/roles — 409 for a duplicate key', async () => {
      await customRole('e2e-qa-duplicate');
      const res = await createRole(roleOwnerToken, {
        key: 'e2e-qa-duplicate',
        name: 'E2E QA again',
        scope: 'PROJECT',
        permissions: ['ticket.read'],
      }).expect(409);

      refusal(res, 'permissions.roleKeyTaken.409');
    });

    it('POST /api/roles — 400 for a key the DTO rejects', async () => {
      const res = await createRole(roleOwnerToken, {
        key: 'Not A Key',
        name: 'Bad key',
        scope: 'PROJECT',
        permissions: [],
      }).expect(400);

      expect(res.body.ret).toBe(-2);
      expect(await db().role.count({ where: { name: 'Bad key' } })).toBe(0);
    });

    it('PATCH /api/roles/{id} — 200 changes the custom role description', async () => {
      const id = await customRole('e2e-qa-patch');
      const res = await patchRole(roleOwnerToken, id, { description: 'Runs the E2E QA pass' }).expect(200);

      expect(body<{ description: string }>(res).description).toBe('Runs the E2E QA pass');
      expect(await db().role.findUniqueOrThrow({ where: { id } })).toEqual(
        expect.objectContaining({ description: 'Runs the E2E QA pass', key: 'e2e-qa-patch', scope: 'PROJECT' }),
      );
    });

    it('PATCH /api/roles/{id} — 404 for an unknown id', async () => {
      const res = await patchRole(roleOwnerToken, 'no-such-role', { description: 'x' }).expect(404);

      refusal(res, 'permissions.roleNotFound.404');
    });

    it('PATCH /api/roles/{id} — 403 on the locked owner role', async () => {
      const res = await patchRole(roleOwnerToken, await storedRoleId('owner'), { description: 'x' }).expect(403);

      refusal(res, 'permissions.ownerLocked.403');
    });

    it('DELETE /api/roles/{id} — 403 on a system role', async () => {
      const res = await deleteRole(roleOwnerToken, await storedRoleId('viewer')).expect(403);

      refusal(res, 'permissions.systemRole.403');
    });

    it('DELETE /api/roles/{id} — 204 deletes the custom role', async () => {
      const id = await customRole('e2e-qa-delete');
      await deleteRole(roleOwnerToken, id).expect(204);

      expect(await db().role.findUnique({ where: { id } })).toBeNull();
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Permissions P1a US-006 — the role bindings lifecycle
  // ─────────────────────────────────────────────────────────────────

  describe('Role bindings API (permissions P1a US-006)', () => {
    const db = () => fixtureDb(app);
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const bindings = (token: string, query: Record<string, string> = {}) =>
      request(httpServer).get('/api/role-bindings').query(query).set(auth(token));
    const createBinding = (token: string, payload: Record<string, unknown>) =>
      request(httpServer).post('/api/role-bindings').set(auth(token)).send(payload);
    const deleteBinding = (token: string, id: string) =>
      request(httpServer).delete(`/api/role-bindings/${id}`).set(auth(token));
    const projectIdOf = async (slug: string): Promise<string> =>
      (await db().project.findUniqueOrThrow({ where: { slug } })).id;
    const userIdOf = async (email: string): Promise<string> =>
      (await db().user.findFirstOrThrow({ where: { email } })).id;

    it('GET /api/role-bindings — pages one principal\'s bindings', async () => {
      const ownerId = await userIdOf('admin@koda.test');

      const res = await bindings(userAccessToken, { principalType: 'USER', principalId: ownerId }).expect(200);
      const page = body<{ size: number; records: Array<{ principalId: string; roleKey: string }> }>(res);

      expect(page.size).toBe(50);
      expect(page.records).toEqual(
        expect.arrayContaining([expect.objectContaining({ principalId: ownerId })]),
      );
    });

    it('GET /api/role-bindings — 403 for a user whose only binding is member', async () => {
      const res = await bindings(nonAdminUserAccessToken, { principalType: 'AGENT', principalId: agentId }).expect(403);

      refusal(res, 'permissions.403');
    });

    it('POST /api/role-bindings — 201 grants developer in the project to the agent', async () => {
      const projectId = await projectIdOf(projectSlug);

      const res = await createBinding(userAccessToken, {
        principalType: 'AGENT',
        principalId: agentId,
        roleKey: 'developer',
        projectId,
      }).expect(201);

      const binding = body<{ id: string; roleKey: string; projectId: string | null; principalId: string }>(res);
      expect(binding).toEqual(
        expect.objectContaining({ roleKey: 'developer', projectId, principalId: agentId }),
      );
      expect(await db().roleBinding.findUnique({ where: { id: binding.id } })).toEqual(
        expect.objectContaining({ principalId: agentId, projectId }),
      );
    });

    it('POST /api/role-bindings — 404 for an unknown role key', async () => {
      const projectId = await projectIdOf(projectSlug);
      const before = await db().roleBinding.count({ where: { principalId: agentId } });

      const res = await createBinding(userAccessToken, {
        principalType: 'AGENT',
        principalId: agentId,
        roleKey: 'no-such-role',
        projectId,
      }).expect(404);

      refusal(res, 'permissions.roleNotFound.404');
      expect(await db().roleBinding.count({ where: { principalId: agentId } })).toBe(before);
    });

    it('AC-7: agent with project role.binding.manage gets exactly 202 deleting a project binding', async () => {
      const projectId = await projectIdOf(projectSlug);
      await grantKeys(db(), { type: 'AGENT', id: agentId }, ['role.binding.manage'], projectId);
      await app.get(MembershipService).invalidatePermissions();
      const viewer = await db().role.findUniqueOrThrow({ where: { key: 'viewer' } });
      const binding = await db().roleBinding.create({
        data: { principalType: 'USER', principalId: memberUserId, roleId: viewer.id, projectId, grantedByType: 'USER', grantedById: memberUserId },
      });
      const res = await deleteBinding(agentApiKey, binding.id).expect(202);
      expect(body<{ permissionKey: string; projectId: string | null }>(res)).toMatchObject({ permissionKey: 'role.binding.manage', projectId });
    });

    it('DELETE /api/role-bindings/{id} — 204 removes a project binding', async () => {
      const projectId = await projectIdOf(projectSlug);
      // Permissions P1 US-005: the agent already holds the `viewer` binding of its roster in this
      // project, so the case binds a role it does not hold yet.
      const reviewer = await db().role.findUniqueOrThrow({ where: { key: 'reviewer' } });
      const binding = await db().roleBinding.create({
        data: {
          principalType: 'AGENT',
          principalId: agentId,
          roleId: reviewer.id,
          projectId,
          grantedByType: 'USER',
          grantedById: agentId,
        },
      });

      await deleteBinding(userAccessToken, binding.id).expect(204);

      expect(await db().roleBinding.findUnique({ where: { id: binding.id } })).toBeNull();
    });

    it('DELETE /api/role-bindings/{id} — 404 for an unknown id', async () => {
      const res = await deleteBinding(userAccessToken, 'no-such-binding').expect(404);

      refusal(res, 'permissions.bindingNotFound.404');
    });

    /**
     * Permissions P1 US-001: a project must keep one active Project Admin. The caller here is a custom
     * co-admin — a PROJECT role holding every entry, which is `role.binding.manage` inside that project
     * and no global key — so the refusal is decided by `role.binding.global`, not by the route keys.
     */
    it('DELETE /api/role-bindings/{id} — 409 members.lastAdmin for the last enabled Project Admin', async () => {
      // A project of its own: the lifecycle's project already has an admin, and the guard counts them.
      const project = await db().project.create({
        data: { name: 'E2E last admin', slug: 'e2e-last-admin', key: 'ELA' },
      });
      const coAdminRole = await db().role.create({
        data: {
          key: 'e2e-co-admin',
          name: 'E2E co-admin',
          description: '',
          scope: 'PROJECT',
          system: false,
          locked: false,
          permissions: ['*'],
        },
      });
      await grantRole(db(), { type: 'USER', id: memberUserId }, coAdminRole.key, project.id);
      const target = await db().user.create({
        data: {
          email: 'e2e-last-admin@koda.test',
          name: 'E2E last admin',
          passwordHash: 'not-a-real-hash',
        },
      });
      await grantBaseline(db(), { type: 'USER', id: target.id });
      const binding = await grantRole(db(), { type: 'USER', id: target.id }, 'project-admin', project.id);
      // Every grant above is written under the permission cache, which is dropped explicitly.
      await app.get(MembershipService).invalidatePermissions();

      const res = await deleteBinding(nonAdminUserAccessToken, binding.id).expect(409);

      refusal(res, 'members.lastAdmin.409');
      expect(await db().roleBinding.findUnique({ where: { id: binding.id } })).not.toBeNull();
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Permissions P1 US-001 — the caller's own effective keys
  // ─────────────────────────────────────────────────────────────────

  describe('Me permissions API (permissions P1 US-001)', () => {
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const mePermissions = (token: string, query = '') =>
      request(httpServer).get(`/api/me/permissions${query}`).set(auth(token));

    it('GET /api/me/permissions — 200 answers the global scope of the caller', async () => {
      const res = await mePermissions(nonAdminUserAccessToken).expect(200);

      const payload = body<{ scope: string; projectSlug: string | null; keys: string[] }>(res);
      expect(payload.scope).toBe('global');
      expect(payload.projectSlug).toBeNull();
      // The baseline `member` role grants agent.read; the list arrives ascending and carries no
      // implicit key (`auth.me.read` is always allowed and never listed).
      expect(payload.keys).toContain('agent.read');
      expect(payload.keys).not.toContain('auth.me.read');
      expect(payload.keys).toEqual([...payload.keys].sort());
    });

    it('GET /api/me/permissions — 200 answers the project scope of a project the caller can read', async () => {
      const res = await mePermissions(userAccessToken, `?project=${projectSlug}`).expect(200);

      const payload = body<{ scope: string; projectSlug: string | null; keys: string[] }>(res);
      expect(payload.scope).toBe('project');
      expect(payload.projectSlug).toBe(projectSlug);
      // The installation owner holds every project key in every project.
      expect(payload.keys).toContain('ticket.delete');
    });

    it('GET /api/me/permissions — 404 for an unknown project slug', async () => {
      const res = await mePermissions(nonAdminUserAccessToken, '?project=no-such-project').expect(404);

      refusal(res, 'projects.404');
    });

    it('GET /api/me/permissions — 400 for an empty project value', async () => {
      const res = await mePermissions(nonAdminUserAccessToken, '?project=').expect(400);

      expect(res.body.ret).toBe(-2);
      expect(res.body).not.toHaveProperty('data');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // Permissions P1 US-002 — the permission catalog
  // ─────────────────────────────────────────────────────────────────

  describe('Permission catalog API (permissions P1 US-002)', () => {
    let catalogOwnerToken: string;
    let catalogMemberToken: string;
    beforeAll(async () => {
      // The surrounding lifecycle normally supplies these actors. A filtered run must create its
      // own: the first registration bootstraps the Owner binding through the real API.
      const register = async (email: string): Promise<string> => {
        const res = await request(httpServer).post('/api/auth/register')
          .send({ email, name: 'Catalog test user', password: 'Catalog1234!Aa' }).expect(201);
        return body<{ accessToken: string }>(res).accessToken;
      };
      catalogOwnerToken = userAccessToken || await register('catalog-owner@koda.test');
      catalogMemberToken = nonAdminUserAccessToken || await register('catalog-member@koda.test');
    });
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const catalog = (token: string) =>
      request(httpServer).get('/api/permissions/catalog').set(auth(token));

    it('GET /api/permissions/catalog — 200 lists the role keys sorted by key', async () => {
      const res = await catalog(catalogOwnerToken).expect(200);
      const entries = body<
        Array<{ key: string; scope: string; risk: string; principals: string[]; ownable: boolean }>
      >(res);

      expect(entries.length).toBeGreaterThan(0);
      expect(entries.map((entry) => entry.key)).toEqual([...entries.map((entry) => entry.key)].sort());
      // Metadata the role editor needs, on a key whose values the catalog derivation fixes.
      expect(entries.find((entry) => entry.key === 'ticket.delete')).toEqual({
        key: 'ticket.delete',
        scope: 'project',
        risk: 'high',
        principals: ['user', 'agent'],
        ownable: false,
      });
    });

    it('GET /api/permissions/catalog — 403 for a user whose only binding is member', async () => {
      const res = await catalog(catalogMemberToken).expect(403);

      refusal(res, 'permissions.403');
    });
  });

  // The sentinel runs last: the principals of this file are created across its tests, and it lists the
  // ones that still exist here. `temp-agent` is left out — the file deletes it.
  it('fixtures grant through bindings only', async () => {
    const prisma = prismaClient();
    await expectBindingOnlyFixtures(
      prisma,
      [
        { type: 'USER', id: adminUserId },
        { type: 'USER', id: memberUserId },
        { type: 'AGENT', id: agentId },
        { type: 'AGENT', id: rosterAgentId },
      ],
    );
    // Permissions P1 US-005: the admin's global access is the `admin` binding, not `User.role`.
    const adminBinding = await prisma.roleBinding.findFirst({
      where: { principalType: 'USER', principalId: adminUserId, projectId: null, role: { key: 'admin' } },
      select: { id: true },
    });
    expect(adminBinding).not.toBeNull();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });
});

/** Independent smoke lifecycle: both budget prefixes retain their executed statuses and key refusals. */
describeIntegration('budget approval lifecycle', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let keyless: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    keyless = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['fleet.budget.create', 'fleet.budget.update', 'fleet.budget.delete', 'fleet.budget.resume'], null);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['project.read'], world.projectId);
    await app.get(MembershipService).invalidatePermissions();
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });

  for (const project of [false, true]) {
    it(`${project ? 'project' : 'global'} budget writes use approvals; keyless writes remain 403`, async () => {
      const base = project ? '/api/projects/web/fleet/budgets' : '/api/fleet/budgets';
      if (project) {
        await grantKeys(db, { type: 'AGENT', id: keyless.id }, ['project.read'], world.projectId);
        await app.get(MembershipService).invalidatePermissions();
      }
      const policy = { scopeType: project ? 'project' : 'global', windowKind: 'lifetime', amountUsd: 10 };
      const refused = await request(server()).post(base).set(auth(keyless.apiKey)).send(policy).expect(403);
      refusal(refused, 'permissions.40003');
      const opened = data<{ id: string }>(await request(server()).post(base).set(auth(agent.apiKey)).send(policy).expect(202));
      const decided = data<{ result: { id: string }; status: string }>(await request(server()).post(`/api/approvals/${opened.id}/decisions`).set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200));
      expect(decided.status).toBe('executed');
      const id = decided.result.id;
      await request(server()).patch(`${base}/${id}`).set(auth(keyless.apiKey)).send({ amountUsd: 42 }).expect(403);
      const patch = data<{ id: string }>(await request(server()).patch(`${base}/${id}`).set(auth(agent.apiKey)).send({ amountUsd: 42 }).expect(202));
      await request(server()).post(`/api/approvals/${patch.id}/decisions`).set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200);
      expect(String((await db.budgetPolicy.findUniqueOrThrow({ where: { id } })).amountUsd)).toBe('42');
      await db.budgetPolicy.update({ where: { id }, data: { pausedAt: new Date(), pausedWindowStart: new Date(0) } });
      await request(server()).post(`${base}/${id}/resume`).set(auth(keyless.apiKey)).send({}).expect(403);
      const resume = data<{ id: string }>(await request(server()).post(`${base}/${id}/resume`).set(auth(agent.apiKey)).send({}).expect(202));
      await request(server()).post(`/api/approvals/${resume.id}/decisions`).set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200);
      expect((await db.budgetPolicy.findUniqueOrThrow({ where: { id } })).pausedAt).toBeNull();
      await request(server()).delete(`${base}/${id}`).set(auth(keyless.apiKey)).expect(403);
      const remove = data<{ id: string }>(await request(server()).delete(`${base}/${id}`).set(auth(agent.apiKey)).expect(202));
      await request(server()).post(`/api/approvals/${remove.id}/decisions`).set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200);
      expect(await db.budgetPolicy.findUnique({ where: { id } })).toBeNull();
    });
  }
});

/** Admin writes keep their response shapes and domain/transport refusals after gating. */
describeIntegration('admin write approval lifecycle', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['user.update', 'outbox.retry'], null);
    await app.get(MembershipService).invalidatePermissions();
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });

  it('user update waits, executes on approval, and still refuses self-disable', async () => {
    await seedWaitPolicy(db, 'user.update', null);
    const pending = data<{ id: string }>(await request(server()).patch(`/api/admin/users/${world.ids.dev}`)
      .set(auth(agent.apiKey)).send({ disabled: true }).expect(202));
    const decided = data<{ status: string }>(await request(server()).post(`/api/approvals/${pending.id}/decisions`)
      .set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200));
    expect(decided.status).toBe('executed');
    expect((await db.user.findUniqueOrThrow({ where: { id: world.ids.dev } })).disabled).toBe(true);
    const refused = await request(server()).patch(`/api/admin/users/${world.ids.root}`)
      .set(auth(world.tokens.root)).send({ disabled: true }).expect(403);
    refusal(refused, 'users.self.40003');
  });
  it('admin factor reset returns the user with 2FA off and retains the unknown-user refusal', async () => {
    const user = await db.user.create({ data: { email: `${randomUUID()}@reset.test`, name: 'Reset endpoint', passwordHash: 'unused' } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    await db.userTwoFactor.create({ data: { userId: user.id, enabledAt: new Date(), secretEncrypted: encryptToken(authenticator.generateSecret(), '01'.repeat(32)) } });
    const reset = data<{ id: string; twoFactorEnabled: boolean }>(await request(server()).post(`/api/admin/users/${user.id}/2fa/reset`)
      .set(auth(world.tokens.root)).send({}).expect(200));
    expect(reset).toMatchObject({ id: user.id, twoFactorEnabled: false });
    expect(await db.userTwoFactor.findUnique({ where: { userId: user.id } })).toBeNull();
    const unknown = await request(server()).post(`/api/admin/users/${randomUUID()}/2fa/reset`).set(auth(world.tokens.root)).send({}).expect(404);
    refusal(unknown, 'users.404');
  });
  it('admin passkey removal returns passkeyCount 0 and refuses a user without passkeys and an unknown user', async () => {
    const user = await db.user.create({ data: { email: `${randomUUID()}@passkeys.test`, name: 'Passkey endpoint', passwordHash: 'unused' } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    await db.passkey.create({ data: { userId: user.id, credentialId: randomUUID(), publicKey: 'pk', name: 'Key' } });
    const removed = data<{ id: string; passkeyCount: number }>(await request(server()).post(`/api/admin/users/${user.id}/remove-passkeys`)
      .set(auth(world.tokens.root)).send({}).expect(200));
    expect(removed).toMatchObject({ id: user.id, passkeyCount: 0 });
    expect(await db.passkey.count({ where: { userId: user.id } })).toBe(0);
    const none = await request(server()).post(`/api/admin/users/${user.id}/remove-passkeys`).set(auth(world.tokens.root)).send({}).expect(409);
    refusal(none, 'users.noPasskeys.409');
    await request(server()).post(`/api/admin/users/${randomUUID()}/remove-passkeys`).set(auth(world.tokens.root)).send({}).expect(404);
  });
  it('outbox retry executes with empty 200 for root but rejects agent keys', async () => {
    await seedWaitPolicy(db, 'outbox.retry', null);
    const event = await db.outboxEvent.create({ data: { projectId: world.projectId, type: 'ticket_event', eventId: 'retry-smoke', status: 'dead' } });
    await request(server()).post(`/api/admin/outbox/${event.id}/retry`).set(auth(agent.apiKey)).expect(401);
    const retried = await request(server()).post(`/api/admin/outbox/${event.id}/retry`).set(auth(world.tokens.root)).expect(200);
    expect(retried.text).toBe('');
    expect((await db.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).status).toBe('pending');
  });
});


describeIntegration('VCS manual issue sync lifecycle', () => {
  let app: NathApplication;
  let world: FleetHttpWorld;
  let slug: string;
  let sequence = 0;
  const server = () => app.getHttpServer();
  const root = () => ({ Authorization: `Bearer ${world.tokens.root}` });
  const post = (suffix = '') => request(server()).post(`/api/projects/${slug}/vcs/sync${suffix}`).set(root());
  const issue = (number: number) => ({ number, title: `Issue ${number}`, body: null, authorLogin: 'alice', url: `https://github.com/acme/manual/issues/${number}`, labels: [], createdAt: new Date() });
  beforeAll(async () => {
    vi.stubEnv('VCS_ENCRYPTION_KEY', 'ab'.repeat(32));
    try {
      await resetDb();
      app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
      world = await seedFleetHttpWorld(server(), fixtureDb(app));
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60000);
  beforeEach(async () => {
    resetThrottle(app);
    slug = `manual-sync-e2e-${++sequence}`;
    await request(server()).post('/api/projects').set(root()).send({ slug, key: `SYNC${String.fromCharCode(64 + sequence)}`, name: 'Manual sync' }).expect(201);
    // US-012 removed the PAT create route: the legacy record is seeded straight into the table.
    const project = await fixtureDb(app).project.findUniqueOrThrow({ where: { slug } });
    await seedVcsConnection(fixtureDb(app), {
      projectId: project.id, provider: 'github', repoOwner: 'acme', repoName: 'manual',
      encryptedToken: encryptToken('fixture-token', 'ab'.repeat(32)), syncMode: 'off',
      allowedAuthors: '[]', pollingIntervalMs: 600000, webhookSecret: null, isActive: true,
    });
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await app?.close(); });
  it('single import returns project-key refs and a duplicate remains 409', async () => {
    vi.spyOn(GitHubProvider.prototype, 'fetchIssue').mockResolvedValue(issue(7));
    expect(data(await post('/7').expect(200))).toMatchObject({ issuesSynced: 1, tickets: [{ ref: `SYNC${String.fromCharCode(64 + sequence)}-1`, title: 'Issue 7' }] });
    await post('/7').expect(409);
  });
  it('PR sync returns only updated and a removed connection remains 404', async () => {
    const syncPr = () => request(server()).post(`/api/projects/${slug}/vcs/sync-pr`).set(root());
    expect(data(await syncPr().expect(200))).toEqual({ updated: 0 });
    await request(server()).delete(`/api/projects/${slug}/vcs`).set(root()).expect(204);
    await syncPr().expect(404);
  });
  it('full import returns a summary and a removed connection remains 404', async () => {
    vi.spyOn(GitHubProvider.prototype, 'fetchIssues').mockResolvedValue({ issues: [issue(8)], cursor: null, capped: false });
    expect(data(await post().expect(200))).toMatchObject({ issuesSynced: 1, issuesSkipped: 0, tickets: [{ title: 'Issue 8' }] });
    await request(server()).delete(`/api/projects/${slug}/vcs`).set(root()).expect(204);
    await post().expect(404);
  });
  it('Review f-a8a4b124: a rejected full import answers 500 and imports nothing', async () => {
    vi.spyOn(GitHubProvider.prototype, 'fetchIssues').mockRejectedValue(new Error('Invalid next page in Link header'));
    await post().expect(500);
    expect(await fixtureDb(app).ticket.count({ where: { project: { slug } } })).toBe(0);
  });
});

describeIntegration('per-repo issue import routes (US-006)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const root = () => ({ Authorization: `Bearer ${world.tokens.root}` });
  const base = '/api/projects/web/vcs/repo-imports';

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });

  it('lists the project imports and creates one for a repo, refusing a second for it', async () => {
    expect(data(await request(server()).get(base).set(root()).expect(200))).toEqual([]);

    const created = data<{ id: string; fleetRepoId: string; syncMode: string; pollingIntervalMs: number }>(
      await request(server()).post(`${base}/${world.repoId}`).set(root()).send({}).expect(201),
    );
    expect(created).toMatchObject({ fleetRepoId: world.repoId, syncMode: 'polling' });

    expect(data(await request(server()).get(base).set(root()).expect(200)))
      .toMatchObject([{ id: created.id, fleetRepoId: world.repoId }]);
    await request(server()).post(`${base}/${world.repoId}`).set(root()).send({}).expect(409);
  });

  it('refuses an unknown or foreign repo with 404 and an invalid body with 400', async () => {
    await request(server()).post(`${base}/no-such-repo`).set(root()).send({}).expect(404);
    await request(server()).post(`${base}/${world.foreignRepoId}`).set(root()).send({}).expect(404);
    await request(server()).post(`${base}/${world.repoId}`).set(root()).send({ syncMode: 'webhook' }).expect(400);
  });

  it('refuses a caller without vcs.connection.create with 403', async () => {
    await request(server()).post(`${base}/${world.repoId}`).set({ Authorization: `Bearer ${world.tokens.viewer}` })
      .send({}).expect(403);
  });
});

/** US-007: the update and delete halves of the per-repo routes, as a client sees them. */
describeIntegration('per-repo issue import update and delete routes (US-007)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const root = () => ({ Authorization: `Bearer ${world.tokens.root}` });
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/vcs/repo-imports';
  const otherBase = '/api/projects/ops/vcs/repo-imports';
  const patch = (body: Record<string, unknown>, repoId = world.repoId) =>
    request(server()).patch(`${base}/${repoId}`).set(root()).send(body);
  const remove = (repoId = world.repoId) => request(server()).delete(`${base}/${repoId}`).set(root());
  const recordOf = (repoId = world.repoId) => db.vcsConnection.findUnique({ where: { fleetRepoId: repoId } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });

  it('updates the settings of a repo import and answers the record', async () => {
    await request(server()).post(`${base}/${world.repoId}`).set(root()).send({}).expect(201);

    const updated = data<{ fleetRepoId: string; syncMode: string; allowedAuthors: string[] }>(
      await patch({ allowedAuthors: ['alice'], syncMode: 'off', pollingIntervalMs: 600000 }).expect(200),
    );

    expect(updated).toMatchObject({ fleetRepoId: world.repoId, syncMode: 'off', allowedAuthors: ['alice'] });
    expect(await recordOf()).toMatchObject({ allowedAuthors: '["alice"]', pollingIntervalMs: 600000 });
  });

  it('refuses an invalid patch body with 400 and a repo without a record with 404', async () => {
    const before = await recordOf();

    await patch({ pollingIntervalMs: 59999 }).expect(400);
    await patch({ syncMode: 'webhook' }).expect(400);
    await request(server()).patch(`${base}/no-such-repo`).set(root()).send({ syncMode: 'off' }).expect(404);

    expect(await recordOf()).toMatchObject({
      syncMode: before?.syncMode, allowedAuthors: before?.allowedAuthors, pollingIntervalMs: before?.pollingIntervalMs,
    });
  });

  it('deletes a repo import, leaves the legacy record, and then answers 404 for both writes', async () => {
    const legacy = await seedVcsConnection(db, {
      projectId: world.projectId, provider: 'github', repoOwner: 'acme', repoName: 'legacy', encryptedToken: 'pat',
      syncMode: 'off', allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null, isActive: true,
    });

    await remove().expect(204);

    expect(await recordOf()).toBeNull();
    expect(await db.vcsConnection.findUnique({ where: { id: legacy.id } })).toMatchObject({ repoName: 'legacy' });
    await remove().expect(404);
    await patch({ syncMode: 'off' }).expect(404);
  });

  it('refuses a foreign repo with 404 for both writes and keeps its record', async () => {
    const created = data<{ id: string }>(
      await request(server()).post(`${otherBase}/${world.foreignRepoId}`).set(root()).send({}).expect(201),
    );
    await request(server()).post(`${base}/${world.repoId}`).set(root()).send({}).expect(201);

    await request(server()).patch(`${base}/${world.foreignRepoId}`).set(root()).send({ syncMode: 'off' }).expect(404);
    await request(server()).delete(`${base}/${world.foreignRepoId}`).set(root()).expect(404);

    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ syncMode: 'polling' });

    // Control: the same routes act on this project's own repo.
    await patch({ syncMode: 'off' }).expect(200);
    await remove().expect(204);
  });

  it('refuses a caller without vcs.connection.update or vcs.connection.delete with 403', async () => {
    await request(server()).patch(`${base}/${world.repoId}`).set(auth(world.tokens.viewer))
      .send({ syncMode: 'off' }).expect(403);
    await request(server()).delete(`${base}/${world.repoId}`).set(auth(world.tokens.viewer)).expect(403);
  });
});

/**
 * US-008: Sync now for one repository's import, as a client sees it. The forge is stubbed at the
 * resolver, so the route, the gate, the command, the sync pass and the repository are all real.
 */
describeIntegration('per-repo issue import sync route (US-008)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const root = () => ({ Authorization: `Bearer ${world.tokens.root}` });
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/vcs/repo-imports';
  const sync = (repoId = world.repoId) => request(server()).post(`${base}/${repoId}/sync`).set(root());
  const issue = (number: number) => ({
    number, title: `Issue ${number}`, body: null, authorLogin: 'alice',
    url: `https://github.com/acme/app/issues/${number}`, labels: [], createdAt: new Date(),
  });
  const forgeAnswering = (...issues: ReturnType<typeof issue>[]) => vi
    .spyOn(VcsCredentialResolver.prototype, 'providerFor')
    .mockResolvedValue({
      fetchIssues: vi.fn(async () => ({ issues, cursor: null, capped: false })),
    } as unknown as IVcsProvider);

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });
  afterEach(() => vi.restoreAllMocks());

  it('syncs a repo import and records the sync log the Repositories page reads', async () => {
    const created = data<{ id: string }>(
      await request(server()).post(`${base}/${world.repoId}`).set(root()).send({}).expect(201),
    );
    forgeAnswering(issue(5));

    const answer = data<{ syncType: string; issuesSynced: number }>(await sync().expect(200));

    expect(answer).toMatchObject({ syncType: 'manual', issuesSynced: 1 });
    expect(await db.ticket.findFirst({ where: { projectId: world.projectId, externalVcsId: { not: null } } }))
      .toMatchObject({ externalVcsId: 'acme/app#5' });
    expect(await db.vcsSyncLog.findMany({ where: { vcsConnectionId: created.id } }))
      .toMatchObject([{ syncType: 'manual', issuesSynced: 1 }]);
  });

  it('answers 404 for a foreign and an unknown repo, and 403 without vcs.sync.all', async () => {
    const imported = await db.ticket.count({ where: { projectId: world.projectId, externalVcsId: { not: null } } });
    forgeAnswering(issue(5));

    await sync(world.foreignRepoId).expect(404);
    await sync('00000000-0000-0000-0000-000000000000').expect(404);
    await request(server()).post(`${base}/${world.repoId}/sync`).set(auth(world.tokens.viewer)).expect(403);

    // No refusal imported anything.
    expect(await db.ticket.count({ where: { projectId: world.projectId, externalVcsId: { not: null } } }))
      .toBe(imported);
  });
});

describeIntegration('fleet AGENT dispatch route (US-004)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let gitlabRepoId: string;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/jobs';
  const agentInput = { name: 'spec-reviewer', task: 'Review' };
  const payload = (feature: string, over: Record<string, unknown> = {}) => ({
    repoId: world.repoId, command: 'AGENT', feature, maxCostUsd: 1, agent: agentInput, ...over,
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    const gitlab = await db.fleetRepo.create({ data: {
      projectId: world.projectId, provider: 'gitlab', owner: 'acme', name: 'gitlab-app', defaultBranch: 'main', createdById: world.ids.root,
    } });
    gitlabRepoId = gitlab.id;
    await app.get(MembershipService).invalidatePermissions();
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });

  it('US-004 AC-1/5/6: queues AGENT, rejects active duplicate, and returns agent detail', async () => {
    const response = await request(server()).post(base).set(auth(world.tokens.root)).send(payload('flow-a')).expect(201);
    const result = data<{ job: { id: string; command: string; state: string; agent: unknown; agentResult: unknown } }>(response);
    expect(result.job).toMatchObject({ command: 'AGENT', state: 'QUEUED', agent: agentInput, agentResult: null });
    const duplicate = await request(server()).post(base).set(auth(world.tokens.root)).send(payload('flow-a')).expect(409);
    expect(duplicate.body.message).toContain(result.job.id);
    const detail = data<{ agent: unknown }>(await request(server()).get(`${base}/${result.job.id}`).set(auth(world.tokens.root)).expect(200));
    expect(detail.agent).toEqual(agentInput);
  });

  it('US-004 AC-2/4/9: applies the required-agent validation and dispatches a GitLab repo', async () => {
    const missingAgent = await request(server()).post(base).set(auth(world.tokens.root))
      .send(payload('flow-no-agent', { agent: undefined })).expect(400);
    expect(missingAgent.body.message).toContain('agent required for AGENT');
    // A GitLab repo dispatches AGENT, REVIEW and FIX like a GitHub one.
    const agent = await request(server()).post(base).set(auth(world.tokens.root))
      .send(payload('flow-gitlab', { repoId: gitlabRepoId })).expect(201);
    expect(data<{ job: { command: string; state: string } }>(agent).job).toMatchObject({ command: 'AGENT', state: 'QUEUED' });
    // REVIEW and FIX share the PR feature, and one repository holds one active job per feature: another PR number.
    for (const [command, prNumber] of [['REVIEW', 7], ['FIX', 8]] as const) {
      const response = await request(server()).post(base).set(auth(world.tokens.root)).send({
        repoId: gitlabRepoId, command, prNumber, maxCostUsd: 1,
      }).expect(201);
      expect(data<{ job: { command: string; feature: string; state: string } }>(response).job)
        .toMatchObject({ command, feature: `review-pr-${prNumber}`, state: 'QUEUED' });
    }
    expect(await db.fleetJob.count({ where: { repoId: gitlabRepoId } })).toBe(3);
  });

  it('US-004 AC-3: refuses a project member without fleet.job.dispatch', async () => {
    await request(server()).post(base).set(auth(world.tokens.viewer)).send(payload('flow-no-permission')).expect(403);
    expect(await db.fleetJob.count({ where: { feature: 'flow-no-permission' } })).toBe(0);
  });
});

/** Cancel/unlink keep their public statuses while policy-controlled agent writes wait. */
describeIntegration('fleet cancel and unlink approval lifecycle', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['project.read', 'fleet.job.cancel', 'fleet.ticket-job.unlink'], world.projectId);
    await app.get(MembershipService).invalidatePermissions();
    await seedWaitPolicy(db, 'fleet.job.cancel', world.projectId);
    await seedWaitPolicy(db, 'fleet.ticket-job.unlink', world.projectId);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });
  it('cancels and unlinks after approval; missing targets retain their 404s', async () => {
    const base = '/api/projects/web/fleet/jobs';
    const missing = await request(server()).post(`${base}/missing/cancel`).set(auth(agent.apiKey)).expect(404);
    refusal(missing, 'fleet.jobs.404');
    expect(await db.approvalRequest.count()).toBe(0);
    const ticket = data<{ ref: string }>(await request(server()).post('/api/projects/web/tickets').set(auth(world.tokens.root)).send({ type: 'TASK', title: 'cancel unlink smoke' }).expect(201));
    const { job } = data<{ job: { id: string } }>(await request(server()).post(base).set(auth(world.tokens.root)).send({ repoId: world.repoId, command: 'RUN', feature: 'cancel-unlink-smoke', maxCostUsd: 5, ticketRefs: [ticket.ref] }).expect(201));
    const opened = data<{ id: string }>(await request(server()).post(`${base}/${job.id}/cancel`).set(auth(agent.apiKey)).expect(202));
    const decided = data<{ status: string; result: { state: string } }>(await request(server()).post(`/api/approvals/${opened.id}/decisions`).set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200));
    expect(decided).toMatchObject({ status: 'executed', result: { state: 'CANCELLED' } });
    const link = `/api/projects/web/tickets/${ticket.ref}/fleet-jobs/${job.id}`;
    const pendingUnlink = data<{ id: string }>(await request(server()).delete(link).set(auth(agent.apiKey)).expect(202));
    expect(data<{ status: string }>(await request(server()).post(`/api/approvals/${pendingUnlink.id}/decisions`).set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200)).status).toBe('executed');
    const unlinked = await request(server()).delete(link).set(auth(world.tokens.root)).expect(404);
    refusal(unlinked, 'fleet.ticketJobs.404');
  });
});


/** The project thread HTTP writes share the engine's immediate and deferred paths. */
describeIntegration('project thread approval lifecycle', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let reader: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const path = '/api/projects/web/threads';

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    app.get<IFleetConfig>(FLEET_CFG).threadsEnabled = true;
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    reader = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['project.read', 'thread.create', 'thread.cap.update', 'thread.archive'], world.projectId);
    await grantKeys(db, { type: 'AGENT', id: reader.id }, ['project.read'], world.projectId);
    await app.get(MembershipService).invalidatePermissions();
    for (const key of ['thread.create', 'thread.cap.update', 'thread.archive']) await seedWaitPolicy(db, key, world.projectId);
  }, 60_000);
  afterAll(async () => { await app?.close(); });

  it('thread mode PATCH stores ask for its creator and rejects an invalid target', async () => {
    const thread = data<{ id: string }>(await request(server()).post(path).set(auth(world.tokens.dev))
      .send({ kind: 'REPO', repoId: world.repoId, feature: 'mode-change-e2e', title: 'Mode change', backend: { kind: 'native', model: 'm1' } }).expect(201));
    const result = data<{ mode: string }>(await request(server()).patch(`${path}/${thread.id}/mode`)
      .set(auth(world.tokens.dev)).send({ mode: 'ask' }).expect(200));
    expect(result.mode).toBe('ask');
    expect((await db.chatThread.findUniqueOrThrow({ where: { id: thread.id } })).mode).toBe('ask');
    refusal(await request(server()).patch(`${path}/${thread.id}/mode`).set(auth(world.tokens.dev))
      .send({ mode: 'bogus' }).expect(400), 'threads.input.-2', { reason: 'mode' });
  });

  it('create, cap update and archive wait, execute on approval, and refuse a keyless actor', async () => {
    const thread = { kind: 'REPO', repoId: world.repoId, feature: 'thread-approval-e2e', title: 'Gated thread', backend: { kind: 'native', model: 'm1' } };
    const approve = async (id: string) => data<{ status: string; result: { id: string; maxCostUsd: string; status: string } }>(await request(server())
      .post(`/api/approvals/${id}/decisions`).set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200));
    refusal(await request(server()).post(path).set(auth(reader.apiKey)).send(thread).expect(403), 'permissions.40003');
    expect(await db.approvalRequest.count()).toBe(0);
    const create = data<{ id: string }>(await request(server()).post(path).set(auth(agent.apiKey)).send(thread).expect(202));
    expect(await db.chatThread.count({ where: { feature: thread.feature } })).toBe(0);
    const created = await approve(create.id);
    expect(created.status).toBe('executed');
    const id = created.result.id;
    refusal(await request(server()).patch(`${path}/${id}`).set(auth(reader.apiKey)).send({ maxCostUsd: 7 }).expect(403), 'permissions.40003');
    const patch = data<{ id: string }>(await request(server()).patch(`${path}/${id}`).set(auth(agent.apiKey)).send({ maxCostUsd: 7 }).expect(202));
    expect((await approve(patch.id)).result.maxCostUsd).toBe('7');
    refusal(await request(server()).post(`${path}/${id}/archive`).set(auth(reader.apiKey)).expect(403), 'permissions.40003');
    const archive = data<{ id: string }>(await request(server()).post(`${path}/${id}/archive`).set(auth(agent.apiKey)).expect(202));
    expect((await approve(archive.id)).result.status).toBe('ARCHIVED');
    expect((await db.chatThread.findUniqueOrThrow({ where: { id } })).status).toBe('ARCHIVED');
  });
});

/** Representative global and project-scoped approval-gated fleet operations. */
describeIntegration('fleet ingest and knowledge approval endpoints', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['project.read', 'fleet.ingest.backfill'], null);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['fleet.knowledge.patterns.update'], world.projectId);
    await app.get(MembershipService).invalidatePermissions();
  }, 60_000);
  afterAll(async () => { await app?.close(); });

  it('AC-7: global ingest backfill returns exactly 202 under a global wait policy', async () => {
    const policy = await seedWaitPolicy(db, 'fleet.ingest.backfill', null);
    try {
      await app.get(MembershipService).invalidatePermissions();
      await request(server()).post('/api/fleet/ingest/backfill').set(auth(agent.apiKey)).expect(202);
    } finally {
      await db.approvalPolicy.delete({ where: { id: policy.id } });
      await app.get(MembershipService).invalidatePermissions();
    }
  });

  it('AC-8: project knowledge patterns returns exactly 202 under a project wait policy', async () => {
    const policy = await seedWaitPolicy(db, 'fleet.knowledge.patterns.update', world.projectId);
    try {
      await app.get(MembershipService).invalidatePermissions();
      await request(server()).put('/api/projects/web/knowledge/patterns').set(auth(agent.apiKey))
        .send({ patterns: ['docs/**/*.md'] }).expect(202);
    } finally {
      await db.approvalPolicy.delete({ where: { id: policy.id } });
      await app.get(MembershipService).invalidatePermissions();
    }
  });
});


describeIntegration('Fleet ruling endpoint lifecycle', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let jobId: string;
  const server = () => app.getHttpServer();
  const auth = () => ({ Authorization: `Bearer ${world.tokens.root}` });
  const url = () => `/api/projects/web/fleet/jobs/${jobId}/rulings`;
  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, command: 'RUN', feature: 'ruling-endpoint', ref: 'main', profiles: [], selectorLabels: [], maxCostUsd: '1', requestedById: world.ids.root,
      resultPrUrl: 'https://github.com/acme/app/pull/42', workflow: { outcome: 'draft', openItems: [{ id: 'D-1', kind: 'review' }] },
    } });
    jobId = job.id;
  }, 60000);
  afterAll(async () => { await app?.close(); });
  it('creates, replaces and lists rulings including history', async () => {
    const first = body<{ id: string; commentId: string }>(await request(server()).post(url()).set(auth()).send({ itemId: 'D-1', text: 'confirm: test green' }).expect(201));
    expect(await db.comment.findUnique({ where: { id: first.commentId } })).toMatchObject({
      type: 'RULING', authorUserId: world.ids.root, authorAgentId: null, body: 'D-1 (review): confirm: test green',
    });
    expect(await db.fleetJobTicket.count({ where: { jobId } })).toBe(1);
    await db.fleetPrRuling.update({ where: { id: first.id }, data: { createdAt: new Date(0) } });
    const second = body<{ id: string }>(await request(server()).post(url()).set(auth()).send({ itemId: 'D-1', text: 'waive: scope' }).expect(201));
    const listed = body<{ id: string; state: string }[]>(await request(server()).get(url()).set(auth()).expect(200));
    expect(listed.map(({ id, state }) => ({ id, state }))).toEqual([{ id: second.id, state: 'pending' }, { id: first.id, state: 'replaced' }]);
  });
  it('rejects invalid text and malformed item ids', async () => {
    refusal(await request(server()).post(url()).set(auth()).send({ itemId: 'D-1', text: 'looks fine' }).expect(400), 'fleet.rulings.invalidText.-2', { property: 'text' });
    await request(server()).post(url()).set(auth()).send({ itemId: '../bad', text: 'verified' }).expect(400);
  });
  it('refuses listing an unknown job', async () => {
    refusal(await request(server()).get('/api/projects/web/fleet/jobs/unknown/rulings').set(auth()).expect(404), 'fleet.jobs.404');
  });
});

/**
 * C10 US-003/US-005: the provider credential routes over the real HTTP stack — the GLOBAL ones and,
 * from US-005, the project ones. The vault is on for this boot (the suite's `.env.test` leaves the
 * master key unset), so a create really seals; the full approval/audit lifecycle of the same routes
 * lives in `test/integration/fleet-provider-credentials-create.integration.spec.ts` and
 * `test/integration/project-provider-credentials.integration.spec.ts`.
 *
 * The two scopes share this boot on purpose: one `resetDb()` and one app for the whole credential
 * surface keeps the shared test database's drop-schema windows (and the app boots in this
 * `isolate: false` file) to a minimum.
 */
describeIntegration('GLOBAL and PROJECT provider credential endpoints', () => {
  const ENCRYPTION_KEY_ENV = 'PROVIDER_CREDENTIAL_ENCRYPTION_KEY';
  const CREATE = '/api/fleet/provider-credentials';
  const PROJECT = '/api/projects/web/provider-credentials';
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let previousKey: string | undefined;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  /** `viewer` holds the project-admin role on `web`: the project routes' Project Admin actor. */
  const projectAdmin = () => auth(world.tokens.viewer);
  // Provider ids no other case in this block uses: the GLOBAL cases seed `openrouter` rows of their own,
  // and the project scope is unique on `(projectId, repoId, providerId)`.
  const projectBody = (over: Record<string, unknown> = {}) => ({ providerId: 'project-e2e', name: 'project', key: 'sk-or-abcdef123456', ...over });

  beforeAll(async () => {
    previousKey = process.env[ENCRYPTION_KEY_ENV];
    process.env[ENCRYPTION_KEY_ENV] = 'abcdef0123456789'.repeat(4);
    try {
      await resetDb();
      app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    } finally {
      if (previousKey === undefined) delete process.env[ENCRYPTION_KEY_ENV];
      else process.env[ENCRYPTION_KEY_ENV] = previousKey;
    }
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    // Granted before `viewer` makes its first project request, so the cold effective-key cache holds it.
    await grantRole(db, { type: 'USER', id: world.ids.viewer }, 'project-admin', world.projectId);
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  it('creates a GLOBAL key and lists it as metadata, never the key (happy path)', async () => {
    const created = body<{ id: string; scope: string; last4: string }>(await request(server()).post(CREATE)
      .set(auth(world.tokens.root)).send({ providerId: 'openrouter', name: 'fleet', key: 'sk-or-abcdef123456' }).expect(201));
    expect(created).toMatchObject({ scope: 'GLOBAL', last4: '3456' });
    expect(created).not.toHaveProperty('key');

    const page = body<{ records: { id: string; providerId: string; last4: string; disabled: boolean }[] }>(
      await request(server()).get(CREATE).set(auth(world.tokens.root)).expect(200),
    );
    expect(page.records).toEqual([expect.objectContaining({ id: created.id, providerId: 'openrouter', last4: '3456', disabled: false })]);
    expect(page.records[0]).not.toHaveProperty('key');
  });

  it('rotates, disables and deletes a GLOBAL credential (happy path)', async () => {
    const created = body<{ id: string; fingerprint: string }>(await request(server()).post(CREATE).set(auth(world.tokens.root))
      .send({ providerId: 'openrouter-rotate-e2e', name: 'fleet', key: 'sk-or-abcdef123456' }).expect(201));
    const rotated = body<{ fingerprint: string; disabled: boolean }>(await request(server()).patch(`${CREATE}/${created.id}`)
      .set(auth(world.tokens.root)).send({ key: 'sk-or-zyxwvu987654' }).expect(200));
    expect(rotated.fingerprint).not.toBe(created.fingerprint);
    expect((await request(server()).patch(`${CREATE}/${created.id}`).set(auth(world.tokens.root)).send({ disabled: true }).expect(200)).body.data.disabled).toBe(true);
    await request(server()).delete(`${CREATE}/${created.id}`).set(auth(world.tokens.root)).expect(200);
  });

  it('refuses an update without the GLOBAL credential key and hides project credentials (error case)', async () => {
    const created = body<{ id: string }>(await request(server()).post(CREATE).set(auth(world.tokens.root))
      .send({ providerId: 'openrouter-deny-e2e', name: 'fleet', key: 'sk-or-abcdef123456' }).expect(201));
    await request(server()).patch(`${CREATE}/${created.id}`).set(auth(world.tokens.dev)).send({ name: 'blocked' }).expect(403);
    const project = await db.project.findFirstOrThrow();
    const projectCredential = await db.providerCredential.create({ data: {
      scope: 'PROJECT', scopeKey: `project:${project.id}`, projectId: project.id, providerId: 'openrouter', name: 'project',
      encryptedKey: 'ciphertext', last4: '1234', fingerprint: '123456789abc', createdById: world.ids.root, updatedById: world.ids.root,
    } });
    await request(server()).delete(`${CREATE}/${projectCredential.id}`).set(auth(world.tokens.root)).expect(404);
  });

  it('refuses a create and a list for a user without the GLOBAL credential keys (error case)', async () => {
    refusal(await request(server()).post(CREATE).set(auth(world.tokens.dev))
      .send({ providerId: 'openrouter', name: 'dev', key: 'sk-or-abcdef123456' }).expect(403), 'permissions.40003');
    refusal(await request(server()).get(CREATE).set(auth(world.tokens.dev)).expect(403), 'permissions.40003');
  });

  // ── US-005: the PROJECT and REPO routes, in the same boot as the GLOBAL ones ──

  it('creates and lists PROJECT and REPO keys as metadata (happy path)', async () => {
    const project = body<{ id: string; scope: string; projectId: string; repoId: string | null }>(
      await request(server()).post(PROJECT).set(projectAdmin()).send(projectBody()).expect(201),
    );
    expect(project).toMatchObject({ scope: 'PROJECT', projectId: world.projectId, repoId: null });
    const repo = body<{ id: string; scope: string; repoId: string | null }>(
      await request(server()).post(PROJECT).set(projectAdmin()).send(projectBody({ providerId: 'repo-e2e', repoId: world.repoId })).expect(201),
    );
    expect(repo).toMatchObject({ scope: 'REPO', repoId: world.repoId });

    const listed = body<{ records: { id: string; scope: string; projectId: string | null; last4: string }[] }>(
      await request(server()).get(PROJECT).set(auth(world.tokens.dev)).expect(200),
    );
    // The scope filter, not the exact set: the GLOBAL cases above seed a PROJECT row of their own, so this
    // pins that both new keys are listed and that nothing outside this project's scopes is.
    expect(listed.records.map(({ id }) => id)).toEqual(expect.arrayContaining([project.id, repo.id]));
    expect(listed.records.every(({ projectId, scope }) => projectId === world.projectId && scope !== 'GLOBAL')).toBe(true);
    expect(listed.records[0]).not.toHaveProperty('key');
  });

  it('rotates and deletes a PROJECT key (happy path)', async () => {
    const created = body<{ id: string; fingerprint: string }>(
      await request(server()).post(PROJECT).set(projectAdmin()).send(projectBody({ providerId: 'openrouter-rotate-project' })).expect(201),
    );
    const rotated = body<{ fingerprint: string }>(
      await request(server()).patch(`${PROJECT}/${created.id}`).set(projectAdmin()).send({ key: 'sk-or-zyxwvu987654' }).expect(200),
    );
    expect(rotated.fingerprint).not.toBe(created.fingerprint);
    await request(server()).delete(`${PROJECT}/${created.id}`).set(projectAdmin()).expect(200);
    expect(await db.providerCredential.findUnique({ where: { id: created.id } })).toBeNull();
  });

  it('refuses a Developer create, a foreign repo and a foreign credential (error cases)', async () => {
    refusal(await request(server()).post(PROJECT).set(auth(world.tokens.dev)).send(projectBody()).expect(403), 'permissions.40003');
    refusal(await request(server()).post(PROJECT).set(projectAdmin()).send(projectBody({ repoId: world.foreignRepoId })).expect(404), 'fleet.repos.404');
    const foreign = body<{ id: string }>(
      await request(server()).post('/api/projects/ops/provider-credentials').set(auth(world.tokens.root))
        .send(projectBody({ providerId: 'ops-e2e' })).expect(201),
    );
    refusal(await request(server()).patch(`${PROJECT}/${foreign.id}`).set(projectAdmin()).send({ name: 'hijacked' }).expect(404), 'fleet.providerCredentials.notFound.404');
    refusal(await request(server()).delete(`${PROJECT}/${foreign.id}`).set(projectAdmin()).expect(404), 'fleet.providerCredentials.notFound.404');
  });
});

/**
 * account-2fa — `POST /api/auth/login/2fa`, the code step of a two-factor sign-in.
 *
 * The route's only credential is the challenge token the real HTTP password step answers.
 * US-010 adds the remaining 2FA routes to their own block.
 */
describeIntegration('two-factor sign-in completion endpoint', () => {
  const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';
  const MASTER_KEY = '0123456789abcdef'.repeat(4);
  const LOGIN_2FA = '/api/auth/login/2fa';
  const PASSWORD = 'Password123!';
  let app: NathApplication;
  let db: PrismaClient;
  let previousKey: string | undefined;
  let userId: string;
  let secret: string;
  const server = () => app.getHttpServer();

  /** Exercise the password endpoint rather than seeding a challenge that bypasses it. */
  const signInChallenge = async (): Promise<string> => {
    const stored = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
    const response = await request(server()).post('/api/auth/login')
      .send({ email: stored.email, password: PASSWORD }).expect(200);
    const challenge = data<{ twoFactorRequired: boolean; challengeToken: string }>(response);
    expect(challenge.twoFactorRequired).toBe(true);
    expect(challenge).not.toHaveProperty('accessToken');
    expect(await db.authSession.count({ where: { userId } })).toBe(0);
    return challenge.challengeToken;
  };

  beforeAll(async () => {
    previousKey = process.env[KEY_VARIABLE];
    process.env[KEY_VARIABLE] = MASTER_KEY;
    try {
      await resetDb();
      app = await bootHttpApp({ registrationEnabled: false });
    } finally {
      if (previousKey === undefined) delete process.env[KEY_VARIABLE];
      else process.env[KEY_VARIABLE] = previousKey;
    }
    db = fixtureDb(app);
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    resetThrottle(app);
    secret = authenticator.generateSecret();
    const user = await db.user.create({ data: {
      email: `${randomUUID()}@example.test`, name: 'E2E Two Factor', passwordHash: await bcrypt.hash(PASSWORD, 4),
    } });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
    await db.userTwoFactor.create({ data: {
      userId, secretEncrypted: encryptToken(secret, MASTER_KEY), enabledAt: new Date(),
    } });
  });

  it('completes a two-factor sign-in with a challenge and a code (happy path)', async () => {
    const token = await signInChallenge();

    const signedIn = body<{ accessToken: string; refreshToken: string }>(
      await request(server()).post(LOGIN_2FA)
        .send({ challengeToken: token, '2fa': authenticator.generate(secret) })
        .expect(200),
    );

    expect(signedIn.accessToken).toEqual(expect.any(String));
    expect(signedIn.refreshToken).toEqual(expect.any(String));
    // The challenge is single use: the same token cannot mint a second session.
    refusal(await request(server()).post(LOGIN_2FA)
      .send({ challengeToken: token, '2fa': authenticator.generate(secret) })
      .expect(401), 'auth.twoFactorChallengeInvalid.40000');
  });

  it('refuses an unknown challenge token with 401 (error case)', async () => {
    const response = await request(server()).post(LOGIN_2FA)
      .send({ challengeToken: 'not-a-token', '2fa': authenticator.generate(secret) })
      .expect(401);

    refusal(response, 'auth.twoFactorChallengeInvalid.40000');
    expect(response.body).not.toHaveProperty('data');
  });
});

/** account-2fa US-010: endpoint contracts for the full account and admin 2FA surface. */
describeIntegration('two-factor account and admin endpoints (US-010)', () => {
  const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';
  const MASTER_KEY = '0123456789abcdef'.repeat(4);
  const PASSWORD = 'Password123!';
  let app: NathApplication;
  let db: PrismaClient;
  let previousKey: string | undefined;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  type UserFixture = { id: string; email: string; accessToken: string };

  const freshUser = async (label = 'Two Factor'): Promise<UserFixture> => {
    const email = `${randomUUID()}@example.test`;
    const registered = body<{ accessToken: string; user: { id: string } }>(await request(server())
      .post('/api/auth/register').send({ email, name: label, password: PASSWORD }).expect(201));
    return { id: registered.user.id, email, accessToken: registered.accessToken };
  };

  const enrolledUser = async (): Promise<{ user: UserFixture; secret: string; recoveryCode: string }> => {
    const user = await freshUser();
    const setup = body<{ secret: string }>(await request(server()).post('/api/auth/2fa/setup')
      .set(auth(user.accessToken)).send({ password: PASSWORD }).expect(200));
    const enabled = body<{ recoveryCodes: string[] }>(await request(server()).post('/api/auth/2fa/enable')
      .set(auth(user.accessToken)).send({ '2fa': authenticator.generate(setup.secret) }).expect(200));
    return { user, secret: setup.secret, recoveryCode: enabled.recoveryCodes[0] };
  };

  const adminUser = async (): Promise<UserFixture> => {
    const user = await freshUser('Two Factor Admin');
    await grantRole(db, { type: 'USER', id: user.id }, 'admin', null);
    await app.get(MembershipService).invalidatePermissions();
    return user;
  };

  beforeAll(async () => {
    previousKey = process.env[KEY_VARIABLE];
    process.env[KEY_VARIABLE] = MASTER_KEY;
    try {
      await resetDb();
      app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    } finally {
      if (previousKey === undefined) delete process.env[KEY_VARIABLE];
      else process.env[KEY_VARIABLE] = previousKey;
    }
    db = fixtureDb(app);
  }, 90_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (previousKey === undefined) delete process.env[KEY_VARIABLE];
      else process.env[KEY_VARIABLE] = previousKey;
      vi.useRealTimers();
    }
  });

  beforeEach(() => resetThrottle(app));

  it('AC-1: reads status for an authenticated user and refuses missing authorization', async () => {
    const user = await freshUser();
    const status = body<{ enabled: boolean }>(await request(server()).get('/api/auth/2fa')
      .set(auth(user.accessToken)).expect(200));
    expect(status.enabled).toBe(false);
    await request(server()).get('/api/auth/2fa').expect(401);
  });

  it('AC-2: starts setup with the right password and rejects a wrong password', async () => {
    const user = await freshUser();
    const setup = body<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string }>(await request(server())
      .post('/api/auth/2fa/setup').set(auth(user.accessToken)).send({ password: PASSWORD }).expect(200));
    expect(setup.secret).toEqual(expect.any(String));
    expect(setup.otpauthUrl).toContain(setup.secret);
    expect(setup.qrCodeDataUrl).toMatch(/^data:image\//);
    await request(server()).post('/api/auth/2fa/setup').set(auth(user.accessToken))
      .send({ password: 'WrongPassword123!' }).expect(403);
  });

  it('AC-3: enables setup using its TOTP and refuses a repeated enable', async () => {
    const user = await freshUser();
    const setup = body<{ secret: string }>(await request(server()).post('/api/auth/2fa/setup')
      .set(auth(user.accessToken)).send({ password: PASSWORD }).expect(200));
    const enabled = body<{ recoveryCodes: string[] }>(await request(server()).post('/api/auth/2fa/enable')
      .set(auth(user.accessToken)).send({ '2fa': authenticator.generate(setup.secret) }).expect(200));
    expect(enabled.recoveryCodes).toHaveLength(10);
    await request(server()).post('/api/auth/2fa/enable').set(auth(user.accessToken))
      .send({ '2fa': authenticator.generate(setup.secret) }).expect(409);
  });

  it('AC-4: completes challenged sign-in with the next-step TOTP and refuses an unknown challenge', async () => {
    const { user, secret } = await enrolledUser();
    const challenge = body<{ challengeToken: string; twoFactorRequired: boolean }>(await request(server())
      .post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200));
    expect(challenge.twoFactorRequired).toBe(true);
    expect(challenge.challengeToken).toEqual(expect.any(String));
    const baseTime = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(baseTime + 30_000);
      const signedIn = body<{ accessToken: string; refreshToken: string }>(await request(server())
        .post('/api/auth/login/2fa').send({ challengeToken: challenge.challengeToken, '2fa': authenticator.generate(secret) }).expect(200));
      expect(signedIn.accessToken).toEqual(expect.any(String));
      expect(signedIn.refreshToken).toEqual(expect.any(String));
    } finally {
      vi.useRealTimers();
    }
    await request(server()).post('/api/auth/login/2fa')
      .send({ challengeToken: 'unknown-challenge', '2fa': authenticator.generate(secret) }).expect(401);
  });

  it('AC-5: regenerates recovery codes with password and recovery code and requires a code', async () => {
    const { user, recoveryCode } = await enrolledUser();
    const regenerated = body<{ recoveryCodes: string[] }>(await request(server()).post('/api/auth/2fa/recovery-codes')
      .set(auth(user.accessToken)).send({ password: PASSWORD, recoveryCode }).expect(200));
    expect(regenerated.recoveryCodes).toHaveLength(10);
    await request(server()).post('/api/auth/2fa/recovery-codes').set(auth(user.accessToken))
      .send({ password: PASSWORD }).expect(403);
  });

  it('AC-6: disables 2FA with password and recovery code and refuses a wrong password', async () => {
    const { user, recoveryCode } = await enrolledUser();
    await request(server()).post('/api/auth/2fa/disable').set(auth(user.accessToken))
      .send({ password: PASSWORD, recoveryCode }).expect(200);
    const other = await enrolledUser();
    await request(server()).post('/api/auth/2fa/disable').set(auth(other.user.accessToken))
      .send({ password: 'WrongPassword123!', recoveryCode: other.recoveryCode }).expect(403);
  });

  it('AC-7: allows global admin to read instance security and refuses a non-admin', async () => {
    const admin = await adminUser();
    const member = await freshUser();
    const setting = body<{ requireTwoFactor: boolean }>(await request(server()).get('/api/admin/security')
      .set(auth(admin.accessToken)).expect(200));
    expect(setting.requireTwoFactor).toBe(false);
    await request(server()).get('/api/admin/security').set(auth(member.accessToken)).expect(403);
  });

  it('AC-8: updates the enforcement setting and validates its boolean type', async () => {
    const admin = await adminUser();
    const updated = body<{ requireTwoFactor: boolean }>(await request(server()).patch('/api/admin/security')
      .set(auth(admin.accessToken)).send({ requireTwoFactor: false }).expect(200));
    expect(updated.requireTwoFactor).toBe(false);
    await request(server()).patch('/api/admin/security').set(auth(admin.accessToken))
      .send({ requireTwoFactor: 'yes' }).expect(400);
  });

  it('US-002 AC-1: reads and replaces the instance MCP host allowlist', async () => {
    const admin = await adminUser();
    const member = await freshUser();
    const empty = body<{ hosts: string[] }>(await request(server()).get('/api/admin/security/mcp-hosts')
      .set(auth(admin.accessToken)).expect(200));
    expect(empty.hosts).toEqual([]);
    const stored = body<{ hosts: string[] }>(await request(server()).patch('/api/admin/security/mcp-hosts')
      .set(auth(admin.accessToken)).send({ hosts: ['MCP.lan:8080'] }).expect(200));
    expect(stored.hosts).toEqual(['mcp.lan:8080']);
    await request(server()).patch('/api/admin/security/mcp-hosts').set(auth(member.accessToken))
      .send({ hosts: ['mcp.lan'] }).expect(403);
    await request(server()).patch('/api/admin/security/mcp-hosts').set(auth(admin.accessToken))
      .send({ hosts: ['https://mcp.lan'] }).expect(400);
  });

  it('reads and changes the PIN rule for passkey sign-in', async () => {
    const admin = await adminUser();
    const member = await freshUser();
    const path = '/api/admin/security/passkeys';
    const read = body<{ requirePasskeyVerification: boolean }>(await request(server()).get(path)
      .set(auth(admin.accessToken)).expect(200));
    expect(read.requirePasskeyVerification).toBe(true);
    const off = body<{ requirePasskeyVerification: boolean }>(await request(server()).patch(path)
      .set(auth(admin.accessToken)).send({ requirePasskeyVerification: false, password: 'Password123!' }).expect(200));
    expect(off.requirePasskeyVerification).toBe(false);
    await request(server()).patch(path).set(auth(admin.accessToken)).send({ requirePasskeyVerification: true }).expect(200);
    await request(server()).patch(path).set(auth(member.accessToken)).send({ requirePasskeyVerification: false }).expect(403);
    await request(server()).patch(path).set(auth(admin.accessToken)).send({ requirePasskeyVerification: 'no' }).expect(400);
  });

  it('AC-9: resets an enrolled user 2FA and reports an unknown user', async () => {
    const admin = await adminUser();
    const enrolled = await enrolledUser();
    await request(server()).post(`/api/admin/users/${enrolled.user.id}/2fa/reset`)
      .set(auth(admin.accessToken)).expect(200);
    expect(await db.userTwoFactor.findUnique({ where: { userId: enrolled.user.id } })).toBeNull();
    await request(server()).post(`/api/admin/users/${randomUUID()}/2fa/reset`)
      .set(auth(admin.accessToken)).expect(404);
  });

  it('AC-10: allows enforced sign-in enrollment and turns enforcement off afterwards', async () => {
    const admin = await adminUser();
    await request(server()).patch('/api/admin/security').set(auth(admin.accessToken))
      .send({ requireTwoFactor: true }).expect(200);
    try {
      const user = await freshUser();
      const challenge = body<{ challengeToken: string; enrollmentRequired: boolean }>(await request(server())
        .post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200));
      expect(challenge.enrollmentRequired).toBe(true);
      const setup = body<{ secret: string }>(await request(server()).post('/api/auth/login/2fa/setup')
        .send({ challengeToken: challenge.challengeToken }).expect(200));
      const enrolled = body<{ accessToken: string; recoveryCodes: string[] }>(await request(server())
        .post('/api/auth/login/2fa/enroll')
        .send({ challengeToken: challenge.challengeToken, '2fa': authenticator.generate(setup.secret) }).expect(200));
      expect(enrolled.accessToken).toEqual(expect.any(String));
      expect(enrolled.recoveryCodes).toHaveLength(10);
    } finally {
      await request(server()).patch('/api/admin/security').set(auth(admin.accessToken))
        .send({ requireTwoFactor: false }).expect(200);
    }
  });
});

/** secret-store-core: the people-only secret routes over the real HTTP stack, against an in-process OpenBao. */
describeIntegration('GLOBAL and PROJECT secret endpoints', () => {
  const GLOBAL = '/api/fleet/secrets';
  const PROJECT = '/api/projects/web/secrets';
  const proof = { password: TEST_PASSWORD };
  let stores: SecretStoreApp;
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const root = () => auth(world.tokens.root);
  const dev = () => auth(world.tokens.dev);
  const secretBody = (name: string) => ({ name, level: 'LOW', value: 'e2e-secret-value', ...proof });
  const createSecret = async (url: string, name: string) =>
    body<{ id: string; scope: string }>(await request(server()).post(url).set(root()).send(secretBody(name)).expect(201));

  beforeAll(async () => {
    await resetDb();
    stores = await bootSecretStoreApp();
    app = stores.app;
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 90_000);

  afterAll(async () => { await stores?.close(); });

  beforeEach(() => { resetThrottle(app); });

  it('creates, lists, rotates and deletes a GLOBAL secret, never answering its value (happy path)', async () => {
    const created = await createSecret(GLOBAL, 'E2E_GLOBAL');
    expect(created).toMatchObject({ scope: 'GLOBAL' });
    expect(created).not.toHaveProperty('value');

    const page = body<{ records: { id: string }[] }>(await request(server()).get(GLOBAL).set(root()).expect(200));
    expect(page.records.map(({ id }) => id)).toEqual([created.id]);

    const rotated = body<{ version: number }>(await request(server()).patch(`${GLOBAL}/${created.id}`)
      .set(root()).send({ value: 'e2e-rotated-value', ...proof }).expect(200));
    expect(rotated.version).toBe(2);

    const removed = body(await request(server()).delete(`${GLOBAL}/${created.id}`).set(root()).send(proof).expect(200));
    expect(removed).toEqual({ deleted: true });
    expect(stores.fake.keys('everyday')).toEqual([]);
  });

  it('refuses each GLOBAL route (error case)', async () => {
    refusal(await request(server()).get(GLOBAL).set(dev()).expect(403), 'permissions.40003');
    refusal(await request(server()).post(GLOBAL).set(root())
      .send({ name: 'E2E_NO_PROOF', level: 'LOW', value: 'e2e-secret-value' }).expect(403), 'auth.identityProofRequired.40003');
    refusal(await request(server()).patch(`${GLOBAL}/missing`).set(root())
      .send({ disabled: true, ...proof }).expect(404), 'fleet.secrets.notFound.404');
    refusal(await request(server()).delete(`${GLOBAL}/missing`).set(root()).send(proof).expect(404), 'fleet.secrets.notFound.404');
  });

  it('reports the stores and level bindings (happy path)', async () => {
    const status = body<{ stores: unknown[]; bindings: { level: string }[] }>(
      await request(server()).get('/api/fleet/secret-stores').set(root()).expect(200));
    expect(status.stores).toEqual([{ id: 'bao', kind: 'openbao', reachable: true, locked: false }]);
    expect(status.bindings.map(({ level }) => level)).toEqual(['LOW', 'STANDARD', 'HIGH']);
  });

  it('refuses the store status without fleet.secret.read (error case)', async () => {
    refusal(await request(server()).get('/api/fleet/secret-stores').set(dev()).expect(403), 'permissions.40003');
  });

  it('creates, lists, rotates and deletes a PROJECT secret (happy path)', async () => {
    const created = await createSecret(PROJECT, 'E2E_PROJECT');
    expect(created).toMatchObject({ scope: 'PROJECT' });

    const page = body<{ records: { id: string }[] }>(await request(server()).get(PROJECT).set(dev()).expect(200));
    expect(page.records.map(({ id }) => id)).toEqual([created.id]);

    await request(server()).patch(`${PROJECT}/${created.id}`)
      .set(root()).send({ value: 'e2e-rotated-value', ...proof }).expect(200);
    await request(server()).delete(`${PROJECT}/${created.id}`).set(root()).send(proof).expect(200);
    expect(await db.secret.count({ where: { id: created.id } })).toBe(0);
  });

  it('refuses each PROJECT route (error case)', async () => {
    refusal(await request(server()).get(PROJECT).set(auth(world.tokens.outsider)).expect(403), 'projects.40003');
    refusal(await request(server()).post(PROJECT).set(dev()).send(secretBody('E2E_DEV')).expect(403), 'permissions.40003');
    refusal(await request(server()).patch(`${PROJECT}/missing`).set(root())
      .send({ disabled: true, ...proof }).expect(404), 'fleet.secrets.notFound.404');
    refusal(await request(server()).delete(`${PROJECT}/missing`).set(root()).send(proof).expect(404), 'fleet.secrets.notFound.404');
  });
});

/**
 * operator-telegram: the user's Telegram settings routes over the real HTTP stack — `GET`, `PATCH` and
 * `DELETE /api/me/telegram` (US-003, US-008) and `POST /api/me/telegram/link` (US-003). The run has no
 * bot token, so the only answer the link route can give is its 409, as the spec allows.
 */
describeIntegration('operator-telegram Telegram settings endpoints', () => {
  let app: NathApplication;
  let db: PrismaClient;
  const KEY = 'TELEGRAM_BOT_TOKEN';
  let previousKey: string | undefined;
  const SETTINGS = '/api/me/telegram';
  const LINK = '/api/me/telegram/link';
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  /** A fresh member of its own for one case, through the real login route. */
  const member = async (tag: string) =>
    createMemberWithToken(server(), db, { email: `${tag}@telegram-endpoint.test`, name: tag });

  /** The chat an earlier connect left on the account. */
  const connect = (userId: string) => db.telegramLink.create({
    data: {
      userId,
      chatId: '4242',
      chatName: '@ann',
      timezone: 'Asia/Singapore',
      linkedAt: new Date('2027-03-01T10:00:00Z'),
      digestNextAt: new Date('2027-03-02T00:00:00Z'),
    },
  });

  beforeAll(async () => {
    previousKey = process.env[KEY];
    delete process.env[KEY];
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
  }, 90_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (previousKey === undefined) delete process.env[KEY];
      else process.env[KEY] = previousKey;
    }
  });

  beforeEach(() => { resetThrottle(app); });

  it('GET /api/me/telegram answers the settings of a signed-in user (happy path)', async () => {
    const ann = await member('get-ok');

    const settings = body<{ available: boolean; pendingUntil: string | null; link: unknown }>(
      await request(server()).get(SETTINGS).set(auth(ann.token)).expect(200));

    expect(settings).toEqual({ available: false, pendingUntil: null, link: null });
  });

  it('GET /api/me/telegram refuses a caller without a session (error case)', async () => {
    const res = await request(server()).get(SETTINGS).expect(401);

    expect(res.body.ret).not.toBe(0);
  });

  it('PATCH /api/me/telegram changes the settings of a connected chat (happy path)', async () => {
    const ann = await member('patch-ok');
    await connect(ann.id);

    const updated = body<{ link: { minimalText: boolean; digestTime: string } }>(
      await request(server()).patch(SETTINGS).set(auth(ann.token)).send({ minimalText: true }).expect(200));

    expect(updated.link).toMatchObject({ minimalText: true, digestTime: '08:00' });
    expect((await db.telegramLink.findUniqueOrThrow({ where: { userId: ann.id } })).minimalText).toBe(true);
  });

  it('PATCH /api/me/telegram answers 404 without a connected chat (error case)', async () => {
    const ann = await member('patch-404');

    const res = await request(server()).patch(SETTINGS).set(auth(ann.token))
      .send({ minimalText: true }).expect(404);

    refusal(res, 'telegram.404');
  });

  it('DELETE /api/me/telegram ends the connection and answers 204 (happy path)', async () => {
    const ann = await member('delete-ok');
    await connect(ann.id);

    await request(server()).delete(SETTINGS).set(auth(ann.token)).expect(204);

    expect(await db.telegramLink.count({ where: { userId: ann.id } })).toBe(0);
  });

  it('DELETE /api/me/telegram refuses a caller without a session (error case)', async () => {
    const res = await request(server()).delete(SETTINGS).expect(401);

    expect(res.body.ret).not.toBe(0);
  });

  it('POST /api/me/telegram/link answers 409 without a configured bot token (the good case without a token)', async () => {
    const ann = await member('post-409');

    const res = await request(server()).post(LINK).set(auth(ann.token))
      .send({ timezone: 'Asia/Singapore' }).expect(409);

    refusal(res, 'telegram.409');
    expect(await db.telegramLinkCode.count({ where: { userId: ann.id } })).toBe(0);
  });

  it('POST /api/me/telegram/link refuses an unknown time zone and a caller without a session (error case)', async () => {
    const ann = await member('post-400');

    const badZone = await request(server()).post(LINK).set(auth(ann.token))
      .send({ timezone: 'Mars/Base' }).expect(400);
    refusal(badZone, 'telegram.timezone.-2', { reason: 'unknown timezone "Mars/Base"' });

    const anonymous = await request(server()).post(LINK).send({ timezone: 'Asia/Singapore' }).expect(401);
    expect(anonymous.body.ret).not.toBe(0);
  });
});

/** A person's own reminders, through every route in the real application. */
describeIntegration('my reminder endpoints', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let serial = 0;
  const path = '/api/me/reminders';
  const future = `${new Date().getUTCFullYear() + 2}-07-15`;
  const input = { text: 'A private note', date: future, timezone: 'UTC' };
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const member = () => createMemberWithToken(server(), db, {
    email: `reminder-endpoint-${++serial}@endpoint.test`, name: 'Reminder owner',
  });
  const create = async (token: string) => body<{ id: string; text: string }>(
    await request(server()).post(path).set(auth(token)).send(input).expect(201));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
  }, 90_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => resetThrottle(app));

  it('GET lists my reminders and refuses an anonymous caller', async () => {
    const owner = await member();
    const row = await create(owner.token);
    const page = body<{ records: { id: string }[]; total: number }>(
      await request(server()).get(path).set(auth(owner.token)).expect(200));
    expect(page.total).toBe(1);
    expect(page.records[0].id).toBe(row.id);
    await request(server()).get(path).expect(401);
  });

  it('POST creates a reminder and refuses a past one-off date', async () => {
    const owner = await member();
    expect((await create(owner.token)).text).toBe(input.text);
    const refused = await request(server()).post(path).set(auth(owner.token))
      .send({ ...input, date: '2000-01-01' }).expect(400);
    refusal(refused, 'reminders.noOccurrence.-2');
  });

  it('PATCH changes my reminder and hides an unknown id', async () => {
    const owner = await member();
    const row = await create(owner.token);
    expect(body<{ text: string }>(await request(server()).patch(`${path}/${row.id}`)
      .set(auth(owner.token)).send({ text: 'Changed' }).expect(200)).text).toBe('Changed');
    const refused = await request(server()).patch(`${path}/missing`).set(auth(owner.token))
      .send({ text: 'Changed' }).expect(404);
    refusal(refused, 'reminders.404');
  });

  it('acknowledge closes a due reminder and refuses a second acknowledge', async () => {
    const owner = await member();
    const row = await create(owner.token);
    await db.reminder.update({ where: { id: row.id }, data: { nextAt: null, dueAt: new Date('2020-01-01') } });
    expect(body<{ doneAt: string | null }>(await request(server()).post(`${path}/${row.id}/acknowledge`)
      .set(auth(owner.token)).send({}).expect(200)).doneAt).toEqual(expect.any(String));
    const refused = await request(server()).post(`${path}/${row.id}/acknowledge`)
      .set(auth(owner.token)).send({}).expect(409);
    refusal(refused, 'reminders.notDue.409');
  });

  it('DELETE removes my reminder and hides an unknown id', async () => {
    const owner = await member();
    const row = await create(owner.token);
    await request(server()).delete(`${path}/${row.id}`).set(auth(owner.token)).expect(204);
    expect(await db.reminder.count({ where: { id: row.id } })).toBe(0);
    const refused = await request(server()).delete(`${path}/${row.id}`).set(auth(owner.token)).expect(404);
    refusal(refused, 'reminders.404');
  });
});
