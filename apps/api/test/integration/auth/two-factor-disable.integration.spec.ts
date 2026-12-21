import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { JwtStrategyProvider } from '@nathapp/nestjs-auth';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { generateRecoveryCodes, hashRecoveryCode } from '@nathapp/nestjs-auth-2fa';
import { PrismaTwoFactorChallengeStore, hashChallengeToken, passwordFingerprint } from '../../../src/auth/two-factor/two-factor-challenge.store';
import { RecoveryCodeService } from '../../../src/auth/two-factor/recovery-code.service';
import { AuthSessionService } from '../../../src/auth/sessions/auth-session.service';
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

  it('AC-7: core force guard consumes the caller recovery code through the registered store', async () => {
    const recoveryStore = app.get(RecoveryCodeService);
    const consume = vi.spyOn(recoveryStore, 'consume');
    try {
      await disable({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0] }).expect(200);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(consume).toHaveBeenCalledWith(expect.objectContaining({ id: userId }), recoveryCodes[0]);
    } finally {
      consume.mockRestore();
    }
  });

  it('AC-9: recovery-code regeneration preserves the used row and deletes other old codes', async () => {
    const preservedHash = hashRecoveryCode(recoveryCodes[0]);
    const response = await request(server).post('/api/auth/2fa/recovery-codes').set(auth())
      .send({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0] }).expect(200);
    const newCodes = data<{ recoveryCodes: string[] }>(response).recoveryCodes;
    expect(newCodes).toHaveLength(10);
    const preserved = await db.twoFactorRecoveryCode.findUniqueOrThrow({ where: { userId_codeHash: { userId, codeHash: preservedHash } } });
    expect(preserved.usedAt).toBeInstanceOf(Date);
    expect(await db.twoFactorRecoveryCode.count({ where: { userId, codeHash: { not: preservedHash } } })).toBe(10);
    const oldOther = await db.twoFactorRecoveryCode.findMany({ where: { userId, codeHash: { in: recoveryCodes.slice(1).map((code) => hashRecoveryCode(code)) } } });
    expect(oldOther).toHaveLength(0);
  });

  it('AC-10: recoveryCode with 2fa is invalid and mutates neither factor nor code', async () => {
    const response = await disable({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0], '2fa': authenticator.generate(secret) }).expect(403);
    expect(response.body.ret).toBe(40006);
    expect(await db.userTwoFactor.findUnique({ where: { userId } })).not.toBeNull();
    const code = await db.twoFactorRecoveryCode.findUniqueOrThrow({ where: { userId_codeHash: { userId, codeHash: hashRecoveryCode(recoveryCodes[0]) } } });
    expect(code.usedAt).toBeNull();
  });

  it('AC-11: recovery-code regeneration without an enabled factor answers 403/40008', async () => {
    await db.userTwoFactor.delete({ where: { userId } });
    const response = await request(server).post('/api/auth/2fa/recovery-codes').set(auth())
      .send({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0] }).expect(403);
    expect(response.body.ret).toBe(40008);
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

  /**
   * The sign-in challenge the password step answers for a user with 2FA on: the row `POST /auth/2fa`
   * deletion has to remove, minted exactly as the challenge store mints it (sha256 of the token, the
   * fingerprint of the account's stored password hash, five minutes of life).
   */
  const signInChallenge = async (token: string) => {
    const stored = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } });
    return await db.twoFactorChallenge.create({
      data: {
        userId,
        tokenHash: hashChallengeToken(token),
        passwordFingerprint: passwordFingerprint(stored.passwordHash),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
  };

  it('AC-10: a sign-in challenge created before the disable answers 401 on the completion route', async () => {
    const token = randomUUID();
    const challenge = await signInChallenge(token);

    await disable({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);

    // The route is the real one: the challenge the server still held for this account is gone, so the
    // token cannot complete a sign-in any more. 401 `auth.twoFactorChallengeInvalid`, never a session.
    const response = await request(server)
      .post('/api/auth/login/2fa')
      .send({ challengeToken: token, '2fa': authenticator.generate(secret) })
      .expect(401);
    expect(response.body.message).toBe('Your sign-in step has expired; sign in again');
    expect(response.body).not.toHaveProperty('accessToken');
    expect(await db.twoFactorChallenge.findUnique({ where: { id: challenge.id } })).toBeNull();
  });

  it('AC-10 control: the same challenge does complete a sign-in before the disable, and only once', async () => {
    const token = randomUUID();
    await signInChallenge(token);
    const code = authenticator.generate(secret);

    const completed = await request(server)
      .post('/api/auth/login/2fa')
      .send({ challengeToken: token, '2fa': code })
      .expect(200);
    expect(data<Pair>(completed)).toMatchObject({ accessToken: expect.any(String), refreshToken: expect.any(String) });

    // One challenge, one session: replaying the spent token is the same 401 the AC-10 case asserts.
    await request(server)
      .post('/api/auth/login/2fa')
      .send({ challengeToken: token, '2fa': code })
      .expect(401);
  });

  it('F5: disable after challenge consumption prevents session issuance', async () => {
    const token = randomUUID();
    const challenge = await signInChallenge(token);
    const sessionCount = await db.authSession.count({ where: { userId } });
    const store = app.get(PrismaTwoFactorChallengeStore);
    const consume = store.consume.bind(store);
    const consumed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const spy = vi.spyOn(store, 'consume').mockImplementationOnce(async (...args) => {
      const result = await consume(...args);
      consumed.resolve();
      await resume.promise;
      return result;
    });
    const completion = request(server).post('/api/auth/login/2fa')
      .send({ challengeToken: token, recoveryCode: recoveryCodes[0] }).then(response => response);
    try {
      await consumed.promise;
      expect((await db.twoFactorChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).consumedAt).not.toBeNull();
      await disable({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[1] }).expect(200);
      expect(await db.userTwoFactor.findUnique({ where: { userId } })).toBeNull();
      resume.resolve();
      const response = await completion;
      expect(response.status).toBe(401);
      expect(response.body).not.toHaveProperty('data.accessToken');
      expect(response.body).not.toHaveProperty('data.refreshToken');
      expect(await db.authSession.count({ where: { userId } })).toBe(sessionCount);
      await request(server).get('/api/auth/me').set(auth()).expect(200);
    } finally {
      resume.resolve();
      await completion;
      spy.mockRestore();
    }
  });

  it('F5: disable waits for a completion that already passed its session fence', async () => {
    const token = randomUUID();
    await signInChallenge(token);
    const sessions = app.get(AuthSessionService);
    const start = sessions.start.bind(sessions);
    const fenced = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const spy = vi.spyOn(sessions, 'start').mockImplementationOnce((input, fence) => start(input, async () => {
      if (fence === undefined) throw new Error('Completion must supply a session fence');
      const allowed = await fence();
      expect(allowed).toBe(true);
      fenced.resolve();
      await resume.promise;
      return allowed;
    }));
    const completion = request(server).post('/api/auth/login/2fa')
      .send({ challengeToken: token, recoveryCode: recoveryCodes[0] }).then(response => response);
    let disabling: Promise<request.Response> | undefined;
    try {
      await fenced.promise;
      disabling = disable({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[1] }).then(response => response);
      // Observe the actual database lock wait, not an arbitrary sleep or HTTP scheduling order.
      await vi.waitFor(async () => {
        const waiting = await db.$queryRaw<{ count: bigint }[]>`
          SELECT count(*) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%UserTwoFactor%'`;
        expect(Number(waiting[0].count)).toBeGreaterThan(0);
      }, { timeout: 2000, interval: 20 });
      resume.resolve();
      expect((await completion).status).toBe(200);
      expect((await disabling).status).toBe(200);
      expect(await db.userTwoFactor.findUnique({ where: { userId } })).toBeNull();
      // This session won before disable; personal disable must not revoke it.
      const completedPair = data<Pair>(await completion);
      await request(server).get('/api/auth/me').set('Authorization', `Bearer ${completedPair.accessToken}`).expect(200);
    } finally {
      resume.resolve();
      await Promise.all([completion, disabling]);
      spy.mockRestore();
    }
  });

  it('AC-12: agent API keys are refused on disable and regeneration by CurrentPasswordGuard', async () => {
    const rawKey = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await db.agent.create({ data: {
      name: 'Two factor agent', slug: randomUUID(), status: 'ACTIVE',
      apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex'),
    } });
    await grantBaseline(db, { type: 'AGENT', id: agent.id });
    await request(server).post('/api/auth/2fa/disable').set('Authorization', `Bearer ${rawKey}`)
      .send({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0] }).expect(401);
    await request(server).post('/api/auth/2fa/recovery-codes').set('Authorization', `Bearer ${rawKey}`)
      .send({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0] }).expect(401);
  });

  it('AC-13: session-less user tokens are refused on disable and regeneration by CurrentPasswordGuard', async () => {
    const legacy = await app.get(JwtStrategyProvider).signAsync({ sub: userId, email, role: 'MEMBER', tokenVersion: 0 });
    await request(server).post('/api/auth/2fa/disable').set('Authorization', `Bearer ${legacy}`)
      .send({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0] }).expect(401);
    await request(server).post('/api/auth/2fa/recovery-codes').set('Authorization', `Bearer ${legacy}`)
      .send({ password: TEST_PASSWORD, recoveryCode: recoveryCodes[0] }).expect(401);
  });

  it('AC-11: missing password answers 403 without consuming the recovery code', async () => {
    const response = await disable({ recoveryCode: recoveryCodes[0] }).expect(403);
    expect(response.body).toMatchObject({ ret: 40003, message: 'The current password is incorrect' });
    const code = await db.twoFactorRecoveryCode.findUnique({ where: { userId_codeHash: { userId, codeHash: hashRecoveryCode(recoveryCodes[0]) } } });
    expect(code?.usedAt).toBeNull();
  });
});
