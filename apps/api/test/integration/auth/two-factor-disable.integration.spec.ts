import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { generateRecoveryCodes, hashRecoveryCode } from '../../../src/auth/two-factor/recovery-codes';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;
const MASTER_KEY = '0123456789abcdef'.repeat(4);
const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';

type Pair = { accessToken: string; refreshToken: string };

async function bootWithKey(): Promise<NathApplication> {
  const previous = process.env[KEY_VARIABLE];
  process.env[KEY_VARIABLE] = MASTER_KEY;
  try {
    return await bootHttpApp({ registrationEnabled: false });
  } finally {
    if (previous === undefined) delete process.env[KEY_VARIABLE];
    else process.env[KEY_VARIABLE] = previous;
  }
}

describeDb('account 2FA disable (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let pair: Pair;
  let secret: string;
  let recoveryCodes: string[];

  const auth = () => ({ Authorization: `Bearer ${pair.accessToken}` });
  const disable = (body: unknown) => request(server).post('/api/auth/2fa/disable').set(auth()).send(body);
  const login = async (): Promise<Pair> => data<Pair>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));

  const enrol = async () => {
    secret = authenticator.generateSecret();
    recoveryCodes = generateRecoveryCodes();
    await db.userTwoFactor.create({ data: { userId, secretEncrypted: encryptToken(secret, MASTER_KEY), enabledAt: new Date() } });
    await db.twoFactorRecoveryCode.createMany({ data: recoveryCodes.map((code) => ({ userId, codeHash: hashRecoveryCode(code) })) });
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootWithKey();
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, TIMEOUT);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    resetThrottle(app);
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({ data: { email, name: 'Two Factor User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
    pair = await login();
    await enrol();
  });

  it('AC-1: correct password and current TOTP answer 200', async () => {
    await disable({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);
  });

  it('AC-2: successful disable deletes factor and recovery-code rows', async () => {
    await disable({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);
    expect(await db.userTwoFactor.findUnique({ where: { userId } })).toBeNull();
    expect(await db.twoFactorRecoveryCode.count({ where: { userId } })).toBe(0);
  });

  it('AC-3: successful disable reports enabled false', async () => {
    await disable({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);
    expect(data(await request(server).get('/api/auth/2fa').set(auth()).expect(200))).toMatchObject({ enabled: false });
  });

  it('AC-4: correct password and unused recovery code answer 200', async () => {
    await disable({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0] }).expect(200);
  });

  it('AC-5: wrong password answers 403 and leaves the factor', async () => {
    await disable({ password: 'incorrect', '2fa': authenticator.generate(secret) }).expect(403);
    expect(await db.userTwoFactor.findUnique({ where: { userId } })).not.toBeNull();
  });

  it('AC-6: wrong TOTP answers 403/40006 and leaves the factor', async () => {
    const invalidCode = authenticator.clone({ epoch: Date.now() + 3 * 30_000 }).generate(secret);
    const response = await disable({ password: TEST_PASSWORD, '2fa': invalidCode }).expect(403);
    expect(response.body.ret).toBe(40006);
    expect(await db.userTwoFactor.findUnique({ where: { userId } })).not.toBeNull();
  });

  it("AC-7: successful disable writes one auth.twoFactor.manage audit entry", async () => {
    await disable({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);
    const entries = await db.auditEntry.findMany({ where: { key: 'auth.twoFactor.manage', resourceId: userId } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'auth.twoFactor.manage', resourceType: 'user', resourceId: userId, projectId: null, summary: 'two-factor disabled', actorType: 'USER', actorId: userId, origin: 'rest' });
  });

  it("AC-8: caller's existing access token still authenticates /auth/me", async () => {
    await disable({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);
    await request(server).get('/api/auth/me').set(auth()).expect(200);
  });

  // This is only the cleanup prerequisite. Once US-006 lands, add the HTTP sequence: create a challenge via
  // /auth/login, disable through this session, then submit that exact challenge to /auth/login/2fa and expect 401.
  it('AC-10 open prerequisite: disable removes unconsumed sign-in challenge rows pending the US-006 HTTP regression', async () => {
    const challenge = await db.twoFactorChallenge.create({ data: { userId, tokenHash: randomUUID(), passwordFingerprint: 'fingerprint', expiresAt: new Date(Date.now() + 60_000) } });
    await disable({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);
    expect(await db.twoFactorChallenge.findUnique({ where: { id: challenge.id } })).toBeNull();
  });

  it('AC-11: missing password answers 403 without consuming the recovery code', async () => {
    const response = await disable({ recoveryCode: recoveryCodes[0] }).expect(403);
    expect(response.body).toMatchObject({ ret: 40003, message: 'The current password is incorrect' });
    const code = await db.twoFactorRecoveryCode.findUnique({ where: { userId_codeHash: { userId, codeHash: hashRecoveryCode(recoveryCodes[0]) } } });
    expect(code?.usedAt).toBeNull();
  });
});
