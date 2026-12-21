/**
 * auth-sessions US-005 — bulk revoke every other live session of the caller, on real Postgres.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/auth/session-revoke-others.integration.spec.ts
 */
import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { JwtStrategyProvider } from '@nathapp/nestjs-auth';
import { NathApplication } from '@nathapp/nestjs-app';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

type Pair = { accessToken: string; refreshToken: string };
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 30_000;
const claimsOf = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
const sessionIdOf = (pair: Pair): string => {
  const sid = claimsOf(pair.accessToken)['sid'];
  if (typeof sid !== 'string') throw new Error('access token carries no sid');
  return sid;
};

describeDb('POST /api/auth/sessions/revoke-others (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let pair: Pair;
  const auth = (token: string = pair.accessToken) => ({ Authorization: `Bearer ${token}` });
  const revokeOthers = (token?: string) => request(server).post('/api/auth/sessions/revoke-others').set(auth(token));
  const me = (token: string) => request(server).get('/api/auth/me').set(auth(token));
  const login = async (address = email): Promise<Pair> =>
    data<Pair>(await request(server).post('/api/auth/login').send({ email: address, password: TEST_PASSWORD }).expect(200));
  const sessionRow = (sessionId: string) => db.authSession.findUniqueOrThrow({ where: { id: sessionId } });
  const revokeEntries = () => db.auditEntry.findMany({ where: { key: 'session.revoke', resourceId: userId } });
  const createUser = async (): Promise<string> => (await db.user.create({
    data: { email: `${randomUUID()}@example.test`, name: 'Other owner', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
  })).id;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, TIMEOUT);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    resetThrottle(app);
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'Session Revoke Others', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    userId = user.id;
    pair = await login();
  });

  it('AC-1: returns the count of two other live sessions', async () => {
    await login();
    await login();
    const response = await revokeOthers().expect(200);
    expect(data(response)).toEqual({ revoked: 2 });
  });

  it("AC-2: marks all other live sessions with user-revoke and preserves the caller's session", async () => {
    const second = await login();
    const third = await login();
    await revokeOthers().expect(200);
    expect((await sessionRow(sessionIdOf(second))).revokedReason).toBe('user-revoke');
    expect((await sessionRow(sessionIdOf(third))).revokedReason).toBe('user-revoke');
    expect((await sessionRow(sessionIdOf(pair))).revokedAt).toBeNull();
  });

  it("AC-3: evicts warmed activity cache for every revoked access token", async () => {
    const second = await login();
    const third = await login();
    await me(second.accessToken).expect(200);
    await me(third.accessToken).expect(200);
    await revokeOthers().expect(200);
    await me(second.accessToken).expect(401);
    await me(third.accessToken).expect(401);
  });

  it("AC-4: preserves the caller's access token", async () => {
    await login();
    await revokeOthers().expect(200);
    await me(pair.accessToken).expect(200);
  });

  it("AC-5: leaves every live session owned by another user untouched", async () => {
    const foreignUserId = await createUser();
    const foreignSessionId = randomUUID();
    await db.authSession.create({ data: { id: foreignSessionId, userId: foreignUserId, expiresAt: new Date(Date.now() + 60_000) } });
    await login();
    await revokeOthers().expect(200);
    expect((await sessionRow(foreignSessionId)).revokedAt).toBeNull();
  });

  it('AC-6: writes one correctly scoped audit entry with the number revoked', async () => {
    await login();
    await login();
    await revokeOthers().expect(200);
    const entries = await revokeEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'session.revoke', resourceType: 'user', resourceId: userId,
      summary: 'other sessions revoked: 2', actorId: userId, projectId: null,
    });
  });

  it('AC-7: does not revoke an expired other session and returns zero', async () => {
    const expiredId = randomUUID();
    await db.authSession.create({ data: { id: expiredId, userId, expiresAt: new Date(Date.now() - 60_000) } });
    const response = await revokeOthers().expect(200);
    expect(data(response)).toEqual({ revoked: 0 });
    expect((await sessionRow(expiredId)).revokedAt).toBeNull();
  });

  it('AC-8: audits a zero-count revoke', async () => {
    const response = await revokeOthers().expect(200);
    expect(data(response)).toEqual({ revoked: 0 });
    const entries = await revokeEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'session.revoke', resourceType: 'user', resourceId: userId, summary: 'other sessions revoked: 0' });
  });

  it('AC-9: refuses an agent API key', async () => {
    const rawKey = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    await db.agent.create({
      data: { name: 'Revoke agent', slug: randomUUID(), status: 'ACTIVE',
        apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex') },
    });
    await revokeOthers(rawKey).expect(401);
  });

  it('AC-10: refuses a user token signed without sid', async () => {
    const legacy = await app.get(JwtStrategyProvider).signAsync({ sub: userId, email, role: 'MEMBER', tokenVersion: 0 });
    await revokeOthers(legacy).expect(401);
  });
});
