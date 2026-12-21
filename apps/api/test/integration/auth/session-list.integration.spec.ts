import { randomUUID, createHmac } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { JwtStrategyProvider } from '@nathapp/nestjs-auth';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

type Pair = { accessToken: string; refreshToken: string };
const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('GET /api/auth/sessions (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let pair: Pair;
  const sessionsUrl = '/api/auth/sessions';
  const auth = (token = pair.accessToken) => ({ Authorization: `Bearer ${token}` });
  const list = (token?: string) => request(server).get(sessionsUrl).set(auth(token));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, 30_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    resetThrottle(app);
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({ data: { email, name: 'Session User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    userId = user.id;
    // Intentionally no role binding: session.read is implicit and own-data scoped by the service.
    pair = data<Pair>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));
  });

  it('AC-1: returns exactly the six public fields for each live row', async () => {
    const response = await list().expect(200);
    expect(Array.isArray(response.body.data)).toBe(true);
    for (const entry of response.body.data as Record<string, unknown>[]) {
      expect(Object.keys(entry).sort()).toEqual(['createdAt', 'current', 'id', 'ip', 'lastActiveAt', 'userAgent'].sort());
    }
  });

  it('AC-2: propagates login User-Agent and marks that login session current', async () => {
    const freshEmail = `${randomUUID()}@example.test`;
    await db.user.create({ data: { email: freshEmail, name: 'UA user', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    const login = data<Pair>(await request(server).post('/api/auth/login').set('user-agent', 'koda-list-test/1.0').send({ email: freshEmail, password: TEST_PASSWORD }).expect(200));
    const response = await list(login.accessToken).expect(200);
    expect(response.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ current: true, userAgent: 'koda-list-test/1.0' })]));
  });

  it('AC-3: marks only the token-named session current', async () => {
    resetThrottle(app);
    const second = data<Pair>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));
    const rows = (await list().expect(200)).body.data as { id: string; current: boolean }[];
    expect(rows.filter((row) => row.current)).toHaveLength(1);
    const tokenPayload = pair.accessToken.split('.')[1] ?? '';
    const callerSid = JSON.parse(Buffer.from(tokenPayload, 'base64url').toString()) as { sid: string };
    expect(rows.find((row) => row.current)?.id).toBe(callerSid.sid);
    expect((await list(second.accessToken).expect(200)).body.data.filter((row: { current: boolean }) => row.current)).toHaveLength(1);
  });

  it('AC-4/5: omits revoked and expired rows', async () => {
    const revokedId = randomUUID();
    const expiredId = randomUUID();
    await db.authSession.createMany({ data: [
      { id: revokedId, userId, expiresAt: new Date(Date.now() + 60_000) },
      { id: expiredId, userId, expiresAt: new Date(Date.now() - 1000) },
    ] });
    await db.authSession.update({ where: { id: revokedId }, data: { revokedAt: new Date(), revokedReason: 'logout' } });
    const ids = (await list().expect(200)).body.data.map((row: { id: string }) => row.id);
    expect(ids).not.toContain(revokedId);
    expect(ids).not.toContain(expiredId);
  });

  it('AC-6: never includes another user’s sessions', async () => {
    const other = await db.user.create({ data: { email: `${randomUUID()}@example.test`, name: 'Other', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    const otherSessionId = randomUUID();
    await db.authSession.create({ data: { id: otherSessionId, userId: other.id, expiresAt: new Date(Date.now() + 60_000) } });
    const ids = (await list().expect(200)).body.data.map((row: { id: string }) => row.id);
    expect(ids).not.toContain(otherSessionId);
  });

  it('AC-7: returns the caller’s three live sessions newest first', async () => {
    const initial = await db.authSession.findFirstOrThrow({ where: { userId } });
    const base = new Date(Date.now() + 1_000);
    await db.authSession.update({ where: { id: initial.id }, data: { lastActiveAt: new Date(base.getTime() - 1_000) } });
    for (const [index, id] of ['session-middle', 'session-new'].entries()) {
      await db.authSession.create({ data: { id, userId, expiresAt: new Date(Date.now() + 60_000), lastActiveAt: new Date(base.getTime() + index * 1_000) } });
    }
    const rows = (await list().expect(200)).body.data as { id: string }[];
    expect(rows.map((row) => row.id)).toEqual(['session-new', 'session-middle', initial.id]);
  });

  it('AC-8: orders equal lastActiveAt values by ascending id', async () => {
    const initial = await db.authSession.findFirstOrThrow({ where: { userId } });
    const tiedAt = new Date(Date.now() + 1_000);
    await db.authSession.update({ where: { id: initial.id }, data: { lastActiveAt: new Date(tiedAt.getTime() - 1_000) } });
    for (const id of ['session-z', 'session-a']) {
      await db.authSession.create({ data: { id, userId, expiresAt: new Date(Date.now() + 60_000), lastActiveAt: tiedAt } });
    }
    const rows = (await list().expect(200)).body.data as { id: string }[];
    expect(rows.slice(0, 2).map((row) => row.id)).toEqual(['session-a', 'session-z']);
  });

  it('AC-9: serializes both timestamps as ISO-8601 strings', async () => {
    const [row] = (await list().expect(200)).body.data;
    expect(row.createdAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(row.lastActiveAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(new Date(row.createdAt).toISOString()).toBe(row.createdAt);
    expect(new Date(row.lastActiveAt).toISOString()).toBe(row.lastActiveAt);
  });

  it('AC-10: refuses agent API keys', async () => {
    const rawKey = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    await db.agent.create({ data: { name: 'Session agent', slug: randomUUID(), status: 'ACTIVE', apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex') } });
    await request(server).get(sessionsUrl).set('Authorization', `Bearer ${rawKey}`).expect(401);
  });

  it('AC-11: refuses user access tokens without a sid claim', async () => {
    const legacy = await app.get(JwtStrategyProvider).signAsync({ sub: userId, email, role: 'MEMBER', tokenVersion: 0 });
    await list(legacy).expect(401);
  });

  it('AC-12: permits a roleless user through implicit session.read', async () => {
    expect(await db.roleBinding.count({ where: { principalType: 'USER', principalId: userId } })).toBe(0);
    await list().expect(200);
  });
});
