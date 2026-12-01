/** auth-sessions US-002 — refresh rotation persists session activity and the latest resolved IP. */
import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaAuthSessionRepository } from '../../../src/auth/sessions/prisma-auth-session.repository';
import { runWithActionContext } from '../../../src/action-context/action-context';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 30_000;
const write = <T>(userId: string, fn: () => Promise<T>): Promise<T> =>
  runWithActionContext({ actor: { type: 'USER', id: userId }, origin: 'rest' }, fn);
interface TokenPair { accessToken: string; refreshToken: string }
const claims = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;

describeIntegration('session last active (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let sessions: PrismaAuthSessionRepository;

  const createLogin = async () => {
    const email = `session-last-active-${randomUUID()}@koda.test`;
    const user = await db.user.create({ data: { email, name: 'Session activity', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    const res = await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200);
    return { userId: user.id, pair: data<TokenPair>(res) };
  };
  const sessionId = (pair: TokenPair): string => {
    const sid = claims(pair.refreshToken).sid;
    if (typeof sid !== 'string') throw new Error('refresh token carries no sid');
    return sid;
  };
  const refresh = (token: string) => request(server).post('/api/auth/refresh').set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    sessions = app.get(PrismaAuthSessionRepository);
  }, TIMEOUT);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });

  it('AC-2/3: writes lastActiveAt and a presented IP on a live session', async () => {
    const { userId } = await createLogin();
    const session = await db.authSession.findFirstOrThrow({ where: { userId } });
    const now = new Date(Date.now() + 1_000);
    const expiresAt = new Date(Date.now() + 86_400_000);
    expect(await write(userId, () => sessions.slideExpiry(session.id, expiresAt, now, '198.51.100.4'))).toBe(true);
    const updated = await db.authSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(updated.lastActiveAt).toEqual(now);
    expect(updated.ip).toBe('198.51.100.4');
  }, TIMEOUT);

  it('AC-4/5: null IP retains the stored IP and still advances lastActiveAt', async () => {
    const { userId } = await createLogin();
    const session = await db.authSession.findFirstOrThrow({ where: { userId } });
    await write(userId, () => db.authSession.update({ where: { id: session.id }, data: { ip: '192.0.2.9' } }));
    const now = new Date(Date.now() + 1_000);
    expect(await write(userId, () => sessions.slideExpiry(session.id, new Date(Date.now() + 86_400_000), now, null))).toBe(true);
    const updated = await db.authSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(updated.ip).toBe('192.0.2.9');
    expect(updated.lastActiveAt).toEqual(now);
  }, TIMEOUT);

  it('AC-6/7: revoked sessions do not slide or change activity', async () => {
    const { userId } = await createLogin();
    const session = await db.authSession.findFirstOrThrow({ where: { userId } });
    const previous = new Date(Date.now() - 3_600_000);
    await write(userId, () => db.authSession.update({ where: { id: session.id }, data: { revokedAt: new Date(), lastActiveAt: previous } }));
    expect(await write(userId, () => sessions.slideExpiry(session.id, new Date(Date.now() + 86_400_000), new Date(), '198.51.100.4'))).toBe(false);
    expect((await db.authSession.findUniqueOrThrow({ where: { id: session.id } })).lastActiveAt).toEqual(previous);
  }, TIMEOUT);

  it('AC-8: successful HTTP refresh advances activity from an hour-old timestamp', async () => {
    const { userId, pair } = await createLogin();
    const id = sessionId(pair);
    await write(userId, () => db.authSession.update({ where: { id }, data: { lastActiveAt: new Date(Date.now() - 3_600_000) } }));
    const requestSentAt = new Date();
    await refresh(pair.refreshToken).expect(200);
    expect((await db.authSession.findUniqueOrThrow({ where: { id, userId } })).lastActiveAt.getTime())
      .toBeGreaterThanOrEqual(requestSentAt.getTime());
  }, TIMEOUT);

  it('AC-9: persists the supplied expiry exactly', async () => {
    const { userId } = await createLogin();
    const session = await db.authSession.findFirstOrThrow({ where: { userId } });
    const expiresAt = new Date(Date.now() + 12_345_678);
    expect(await write(userId, () => sessions.slideExpiry(session.id, expiresAt, new Date(), null))).toBe(true);
    expect((await db.authSession.findUniqueOrThrow({ where: { id: session.id } })).expiresAt).toEqual(expiresAt);
  }, TIMEOUT);
});
