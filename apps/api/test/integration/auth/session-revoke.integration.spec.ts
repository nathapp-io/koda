/**
 * auth-sessions US-004 — revoking one other session of the caller, on real Postgres.
 *
 * Every case goes through the booted API (real guards, filters and i18n) and through the real store
 * for the state, never a stub: `DELETE /api/auth/sessions/:id` is only meaningful if the row it
 * names really ends, the cached activity answer really goes, and a refusal really writes nothing.
 *
 * The caller's own session is the `pair` every test logs in with; "another session" is a second
 * login of the same user, which is what a second device is.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/session-revoke.integration.spec.ts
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

/** The `sid` of a signed access token, without verifying it: the tests only read the identifier. */
const claimsOf = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;

const sessionIdOf = (pair: Pair): string => {
  const sid = claimsOf(pair.accessToken)['sid'];
  if (typeof sid !== 'string') throw new Error('access token carries no sid');
  return sid;
};

describeDb('DELETE /api/auth/sessions/:id (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  /** The caller's own (current) session — the token every request below authenticates with. */
  let pair: Pair;

  const auth = (token: string = pair.accessToken) => ({ Authorization: `Bearer ${token}` });
  const revoke = (sessionId: string, token?: string) =>
    request(server).delete(`/api/auth/sessions/${sessionId}`).set(auth(token));
  const me = (token: string) => request(server).get('/api/auth/me').set(auth(token));
  const refresh = (refreshToken: string) =>
    request(server).post('/api/auth/refresh').set('Authorization', `Bearer ${refreshToken}`);
  const login = async (address = email): Promise<Pair> =>
    data<Pair>(await request(server).post('/api/auth/login').send({ email: address, password: TEST_PASSWORD }).expect(200));
  const sessionRow = (sessionId: string) => db.authSession.findUniqueOrThrow({ where: { id: sessionId } });
  /** This test's `session.revoke` entries — `resourceId` is the caller, which is new per test. */
  const revokeEntries = () => db.auditEntry.findMany({ where: { key: 'session.revoke', resourceId: userId } });
  const createUser = async (name: string): Promise<string> => {
    const created = await db.user.create({
      data: { email: `${randomUUID()}@example.test`, name, passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    return created.id;
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    // Every case signs in at least twice and the login route is throttled at 5/min per address.
    resetThrottle(app);
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'Session Revoke', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    userId = user.id;
    // Intentionally no role binding: session.revoke is implicit and own-data scoped by the service.
    pair = await login();
  });

  it('AC-1: answers 200 for another live session of the caller', async () => {
    const second = await login();

    const response = await revoke(sessionIdOf(second)).expect(200);

    expect(data(response)).toEqual({});
  });

  it('AC-2: records the user-revoke reason on the revoked row', async () => {
    const second = await login();
    const sessionId = sessionIdOf(second);

    await revoke(sessionId).expect(200);

    const row = await sessionRow(sessionId);
    expect(row.revokedReason).toBe('user-revoke');
    expect(row.revokedAt).not.toBeNull();
  });

  it("AC-3: the revoked session's access token is refused on the next request", async () => {
    const second = await login();
    const sessionId = sessionIdOf(second);
    // Warm the 60 s session-activity cache, so the refusal proves the eviction and not a miss.
    await me(second.accessToken).expect(200);

    await revoke(sessionId).expect(200);

    await me(second.accessToken).expect(401);
  });

  it("AC-4: the revoked session's refresh token is refused", async () => {
    const second = await login();
    // A working pair first, so the 401 below is the revoke and not a token this service never honoured.
    const rotated = data<Pair>(await refresh(second.refreshToken).expect(200));

    await revoke(sessionIdOf(second)).expect(200);

    await refresh(rotated.refreshToken).expect(401);
  });

  it('AC-5: writes one audit entry naming the caller and the revoked session', async () => {
    const second = await login();

    await revoke(sessionIdOf(second)).expect(200);

    const entries = await revokeEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'session.revoke',
      resourceType: 'user',
      resourceId: userId,
      summary: 'session revoked',
      actorId: userId,
      projectId: null,
    });
  });

  it("AC-6: answers 400 for the caller's own current session", async () => {
    const sessionId = sessionIdOf(pair);

    const response = await revoke(sessionId).expect(400);

    expect(response.body.message).toBe('Use Sign out to end the current session');
    expect((await sessionRow(sessionId)).revokedAt).toBeNull();
  });

  it('AC-7: leaves the caller signed in after refusing its own session', async () => {
    await revoke(sessionIdOf(pair)).expect(400);

    await me(pair.accessToken).expect(200);
  });

  it("AC-8: answers 404 for another user's live session", async () => {
    const otherId = await createUser('Other owner');
    const otherSessionId = randomUUID();
    await db.authSession.create({ data: { id: otherSessionId, userId: otherId, expiresAt: new Date(Date.now() + 60_000) } });

    const response = await revoke(otherSessionId).expect(404);

    expect(response.body.message).toBe('Session not found');
  });

  it("AC-9: leaves another user's session live", async () => {
    const otherId = await createUser('Other owner');
    const otherSessionId = randomUUID();
    await db.authSession.create({ data: { id: otherSessionId, userId: otherId, expiresAt: new Date(Date.now() + 60_000) } });
    const second = await login();

    await revoke(otherSessionId).expect(404);
    expect((await sessionRow(otherSessionId)).revokedAt).toBeNull();

    // The control that keeps this assertion honest: the same request does revoke the caller's own
    // live session, so the untouched foreign row is about ownership and not a dead endpoint.
    await revoke(sessionIdOf(second)).expect(200);
    expect((await sessionRow(sessionIdOf(second))).revokedAt).not.toBeNull();
  });

  it('AC-10: answers 404 for an already revoked session of the caller', async () => {
    const second = await login();
    const sessionId = sessionIdOf(second);
    await db.authSession.update({
      where: { id: sessionId },
      data: { revokedAt: new Date(), revokedReason: 'logout' },
    });

    const response = await revoke(sessionId).expect(404);

    // The service's own not-found answer, not the router's "no such route".
    expect(response.body.message).toBe('Session not found');
  });

  it('AC-11: writes no audit entry for an already revoked session', async () => {
    const second = await login();
    const sessionId = sessionIdOf(second);
    await db.authSession.update({
      where: { id: sessionId },
      data: { revokedAt: new Date(), revokedReason: 'logout' },
    });

    await revoke(sessionId).expect(404);
    expect(await revokeEntries()).toEqual([]);

    // The control: a live session of the same caller does record one, so an empty result above is
    // the refusal's doing and not a route that never records.
    const third = await login();
    await revoke(sessionIdOf(third)).expect(200);
    expect(await revokeEntries()).toHaveLength(1);
  });

  it('AC-12: answers 404 for an expired session of the caller', async () => {
    const expiredId = randomUUID();
    await db.authSession.create({
      data: { id: expiredId, userId, expiresAt: new Date(Date.now() - 60_000) },
    });

    const response = await revoke(expiredId).expect(404);

    expect(response.body.message).toBe('Session not found');
    expect((await sessionRow(expiredId)).revokedAt).toBeNull();
  });

  it('AC-13: refuses an agent API key', async () => {
    const rawKey = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    await db.agent.create({
      data: {
        name: 'Revoke agent',
        slug: randomUUID(),
        status: 'ACTIVE',
        apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex'),
      },
    });

    const second = await login();

    await revoke(sessionIdOf(second), rawKey).expect(401);
    expect((await sessionRow(sessionIdOf(second))).revokedAt).toBeNull();
  });

  it('AC-14: refuses a user access token signed without a sid claim', async () => {
    const legacy = await app.get(JwtStrategyProvider).signAsync({ sub: userId, email, role: 'MEMBER', tokenVersion: 0 });
    const second = await login();

    await revoke(sessionIdOf(second), legacy).expect(401);
    expect((await sessionRow(sessionIdOf(second))).revokedAt).toBeNull();
  });

  it('AC-15: an unknown, foreign or expired target changes no row and writes no entry', async () => {
    const otherId = await createUser('Untouched owner');
    const foreignId = randomUUID();
    await db.authSession.create({ data: { id: foreignId, userId: otherId, expiresAt: new Date(Date.now() + 60_000) } });
    await db.refreshToken.create({ data: { id: randomUUID(), sessionId: foreignId } });
    const expiredId = randomUUID();
    await db.authSession.create({ data: { id: expiredId, userId, expiresAt: new Date(Date.now() - 60_000) } });
    const second = await login();

    const sessionsBefore = await db.authSession.findMany({ orderBy: { id: 'asc' } });
    const tokensBefore = await db.refreshToken.findMany({ orderBy: { id: 'asc' } });
    const auditBefore = await db.auditEntry.count();

    await revoke(randomUUID()).expect(404);
    await revoke(foreignId).expect(404);
    await revoke(expiredId).expect(404);

    expect(await db.authSession.findMany({ orderBy: { id: 'asc' } })).toEqual(sessionsBefore);
    expect(await db.refreshToken.findMany({ orderBy: { id: 'asc' } })).toEqual(tokensBefore);
    expect(await db.auditEntry.count()).toBe(auditBefore);
    expect(await revokeEntries()).toEqual([]);

    // The control: the same endpoint does write when the target is the caller's own live session, so
    // "nothing changed" above is the three refusals' doing.
    await revoke(sessionIdOf(second)).expect(200);
    const beforeById = new Map(sessionsBefore.map((row) => [row.id, row]));
    const newlyRevoked = (await db.authSession.findMany({ orderBy: { id: 'asc' } }))
      .filter((row) => row.revokedAt !== null && beforeById.get(row.id)?.revokedAt === null)
      .map((row) => row.id);
    expect(newlyRevoked).toEqual([sessionIdOf(second)]);
    expect(await revokeEntries()).toHaveLength(1);
  });
});
