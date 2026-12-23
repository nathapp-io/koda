import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { hashPasswordResetToken } from '../../../src/auth/password-reset/password-reset-token';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { backendPid, waitForBlockedWrite } from '../../helpers/wait-for-blocked-write';
import { fixtureDb } from '../../helpers/action-context';

/**
 * account-passkeys US-005 — removing a passkey, and the reset answer.
 * Run: cd apps/api && bun run test:scoped test/integration/auth/passkey-remove.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;
const MASTER_KEY = '0123456789abcdef'.repeat(4);

async function bootWith(env: Record<string, string | undefined>): Promise<NathApplication> {
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await bootHttpApp({ registrationEnabled: false });
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describeDb('passkey removal and reset answer (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let token: string;

  const auth = (t: string = token) => ({ Authorization: `Bearer ${t}` });
  const remove = (id: string, body: unknown, t?: string) =>
    request(server).post(`/api/auth/passkeys/${id}/remove`).set(auth(t)).send(body);
  const list = (t?: string) => request(server).get('/api/auth/passkeys').set(auth(t));
  const seed = (uid: string, name: string) =>
    db.passkey.create({ data: { userId: uid, credentialId: `c-${randomUUID()}`, publicKey: 'pk', name } });
  const agentKey = async (): Promise<string> => {
    const rawKey = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await db.agent.create({
      data: { name: 'A', slug: randomUUID(), status: 'ACTIVE', apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex') },
    });
    await grantBaseline(db, { type: 'AGENT', id: agent.id });
    return rawKey;
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootWith({ WEB_PUBLIC_URL: 'http://localhost:3000', TWO_FACTOR_ENCRYPTION_KEY: MASTER_KEY });
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, TIMEOUT);
  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    resetThrottle(app);
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({ data: { email, name: 'Remove User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
    const login = await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200);
    token = data<{ accessToken: string }>(login).accessToken;
  }, TIMEOUT);

  it('an id PostgreSQL cannot store answers 404, not 500', async () => {
    await remove('x%00', { password: TEST_PASSWORD }).expect(404);
  });

  it('AC-1: after removal the list no longer shows the passkey', async () => {
    const keep = await seed(userId, 'keep');
    const gone = await seed(userId, 'gone');
    const res = await remove(gone.id, { password: TEST_PASSWORD }).expect(200);
    expect(data(res)).toEqual({});
    const rows = data<{ id: string }[]>(await list().expect(200));
    expect(rows.map((r) => r.id)).toEqual([keep.id]);
  });

  it('refuses removal if the session is revoked while waiting for the user lock', async () => {
    const key = await seed(userId, 'Laptop');
    let pending!: Promise<number>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      const pid = await backendPid(tx);
      pending = remove(key.id, { password: TEST_PASSWORD }).then((res) => res.status);
      await waitForBlockedWrite(tx, pid, pending, 'passkey removal');
      await tx.authSession.updateMany({ where: { userId }, data: { revokedAt: new Date(), revokedReason: 'password-change' } });
    }, { timeout: TIMEOUT });
    expect(await pending).toBe(401);
    expect(await db.passkey.count({ where: { id: key.id } })).toBe(1);
  }, TIMEOUT);

  it('AC-2: a wrong password keeps the passkey', async () => {
    const k = await seed(userId, 'k');
    await remove(k.id, { password: 'nope' }).expect(403);
    expect(await db.passkey.count({ where: { id: k.id } })).toBe(1);
  });

  it('AC-3: 2FA on, right password and no code answers 403 ret 40005', async () => {
    await db.userTwoFactor.create({ data: { userId, secretEncrypted: encryptToken(authenticator.generateSecret(), MASTER_KEY), enabledAt: new Date() } });
    const k = await seed(userId, 'k');
    const res = await remove(k.id, { password: TEST_PASSWORD }).expect(403);
    expect(res.body.ret).toBe(40005);
    expect(await db.passkey.count({ where: { id: k.id } })).toBe(1);
  });

  it('AC-4: another user\'s passkey answers 404 passkeyNotFound', async () => {
    const other = await db.user.create({ data: { email: `${randomUUID()}@example.test`, name: 'O', passwordHash: 'x' } });
    await grantBaseline(db, { type: 'USER', id: other.id });
    const theirs = await seed(other.id, 'theirs');
    const res = await remove(theirs.id, { password: TEST_PASSWORD }).expect(404);
    expect(res.body.message).toBe('Passkey not found');
    expect(await db.passkey.count({ where: { id: theirs.id } })).toBe(1);
  });

  it('AC-6: the caller\'s access token still works after removal', async () => {
    const k = await seed(userId, 'k');
    await remove(k.id, { password: TEST_PASSWORD }).expect(200);
    await request(server).get('/api/auth/me').set(auth()).expect(200);
  });

  it('AC-7: a removal leaves one audit entry', async () => {
    const k = await seed(userId, 'Laptop');
    const before = await db.auditEntry.count({ where: { key: 'auth.passkey.manage' } });
    await remove(k.id, { password: TEST_PASSWORD }).expect(200);
    expect(await db.auditEntry.count({ where: { key: 'auth.passkey.manage' } })).toBe(before + 1);
    const entry = await db.auditEntry.findFirstOrThrow({ where: { key: 'auth.passkey.manage' }, orderBy: { createdAt: 'desc' } });
    expect(entry.summary).toBe('passkey removed: Laptop');
  });

  it('AC-8: GET /auth/passkeys with an agent key answers 401', async () => {
    await list(await agentKey()).expect(401);
  });

  it('AC-9: removal with an agent key answers 401', async () => {
    const k = await seed(userId, 'k');
    await remove(k.id, { password: TEST_PASSWORD }, await agentKey()).expect(401);
  });

  const resetToken = async (): Promise<string> => {
    const raw = randomUUID();
    await db.passwordResetToken.create({ data: { userId, tokenHash: hashPasswordResetToken(raw), expiresAt: new Date(Date.now() + 600_000) } });
    return raw;
  };

  it('AC-10/12: reset for an account with a passkey answers hasPasskeys true and keeps the key', async () => {
    await seed(userId, 'k');
    const raw = await resetToken();
    const res = await request(server).post('/api/auth/password-reset/confirm').send({ token: raw, newPassword: 'Different123!' }).expect(200);
    expect(data(res)).toEqual({ hasPasskeys: true });
    expect(await db.passkey.count({ where: { userId } })).toBe(1);
  });

  it('AC-11: reset for an account without a passkey answers hasPasskeys false', async () => {
    const raw = await resetToken();
    const res = await request(server).post('/api/auth/password-reset/confirm').send({ token: raw, newPassword: 'Different123!' }).expect(200);
    expect(data(res)).toEqual({ hasPasskeys: false });
  });

  it('AC-13: a password change keeps the passkeys', async () => {
    await seed(userId, 'k');
    await request(server).post('/api/auth/password').set(auth())
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'Different123!' }).expect(200);
    expect(await db.passkey.count({ where: { userId } })).toBe(1);
  });

  it('AC-14: the sixth removal within a minute answers 429', async () => {
    for (let i = 0; i < 5; i++) await remove('x', { password: 'nope' }).expect(403);
    await remove('x', { password: 'nope' }).expect(429);
  });
});

describeDb('passkey removal without WEB_PUBLIC_URL (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;

  beforeAll(async () => {
    await resetDb();
    app = await bootWith({ WEB_PUBLIC_URL: undefined });
    db = fixtureDb(app);
  }, TIMEOUT);
  afterAll(async () => { await app?.close(); });

  it('AC-5: the right password answers 200', async () => {
    const email = `${randomUUID()}@example.test`;
    const user = await db.user.create({ data: { email, name: 'U', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    resetThrottle(app);
    const server = app.getHttpServer();
    const login = await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200);
    const t = data<{ accessToken: string }>(login).accessToken;
    const k = await db.passkey.create({ data: { userId: user.id, credentialId: `c-${randomUUID()}`, publicKey: 'pk', name: 'k' } });
    await request(server).post(`/api/auth/passkeys/${k.id}/remove`).set({ Authorization: `Bearer ${t}` }).send({ password: TEST_PASSWORD }).expect(200);
  });
});
