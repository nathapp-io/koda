import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { generateRecoveryCodes, hashRecoveryCode } from '@nathapp/nestjs-auth-2fa';
import { RecoveryCodeService } from '../../../src/auth/two-factor/recovery-code.service';
import { PrismaTotpReplayStore } from '../../../src/auth/two-factor/prisma-totp-replay.store';
import {
  CHALLENGE_TTL_SECONDS,
  PrismaTwoFactorChallengeStore,
  hashChallengeToken,
  passwordFingerprint,
} from '../../../src/auth/two-factor/two-factor-challenge.store';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';

const describeDb = canRunDbTests() ? describe : describe.skip;
const MASTER_KEY = '0123456789abcdef'.repeat(4);
type Challenge = { twoFactorRequired: true; enrollmentRequired: boolean; challengeToken: string; expiresAt: string };
type Pair = { accessToken: string; refreshToken: string };

describeDb('two-step sign-in (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let passwordHash: string;
  let secret: string;
  let recoveryCodes: string[];
  const login = () => request(app.getHttpServer()).post('/api/auth/login').send({ email, password: TEST_PASSWORD });
  const challenge = async () => {
    const result = data<Challenge>(await login().expect(200));
    expect(result.twoFactorRequired).toBe(true);
    expect(result.challengeToken).toEqual(expect.any(String));
    return result;
  };
  const complete = (body: object) => request(app.getHttpServer()).post('/api/auth/login/2fa').send(body);
  const sessions = () => db.authSession.count({ where: { userId } });
  const wrongCode = () => 'not-a-totp';

  beforeAll(async () => {
    await resetDb();
    const previous = process.env.TWO_FACTOR_ENCRYPTION_KEY;
    process.env.TWO_FACTOR_ENCRYPTION_KEY = MASTER_KEY;
    try { app = await bootHttpApp({ registrationEnabled: false }); }
    finally {
      if (previous === undefined) delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
      else process.env.TWO_FACTOR_ENCRYPTION_KEY = previous;
    }
    db = fixtureDb(app);
    await expectGuardActive(app);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(async () => {
    resetThrottle(app);
    email = `${randomUUID()}@two-factor.test`;
    passwordHash = await bcrypt.hash(TEST_PASSWORD, 4);
    const user = await db.user.create({ data: { email, name: 'Two-step user', passwordHash } });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
    secret = authenticator.generateSecret();
    recoveryCodes = generateRecoveryCodes();
    await db.userTwoFactor.create({ data: { userId, secretEncrypted: encryptToken(secret, MASTER_KEY), enabledAt: new Date() } });
    await db.twoFactorRecoveryCode.createMany({ data: recoveryCodes.map(code => ({ userId, codeHash: hashRecoveryCode(code) })) });
  });

  it('AC-1: enabled 2FA returns a five-minute challenge without tokens or a session', async () => {
    const before = Date.now();
    const result = await challenge();
    expect(result).toMatchObject({ twoFactorRequired: true, enrollmentRequired: false });
    expect(result).not.toHaveProperty('accessToken');
    expect(result).not.toHaveProperty('refreshToken');
    expect(Math.abs(Date.parse(result.expiresAt) - before - 300_000)).toBeLessThanOrEqual(2000);
    expect(result.challengeToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await db.twoFactorChallenge.findUniqueOrThrow({ where: { tokenHash: hashChallengeToken(result.challengeToken) } });
    expect(stored).toMatchObject({ userId, enrollment: false, attempts: 0, consumedAt: null, passwordFingerprint: passwordFingerprint(passwordHash) });
    expect(stored.expiresAt.toISOString()).toBe(result.expiresAt);
    expect(await sessions()).toBe(0);
  });

  it.each(['pending', 'absent'] as const)('AC-3: %s factor does not block password-only login with enforcement off', async state => {
    if (state === 'pending') await db.userTwoFactor.update({ where: { userId }, data: { enabledAt: null } });
    else await db.userTwoFactor.delete({ where: { userId } });
    const result = data<Pair>(await login().expect(200));
    expect(result.accessToken).toEqual(expect.any(String));
    expect(await sessions()).toBe(1);
    expect(await db.twoFactorChallenge.count({ where: { userId } })).toBe(0);
  });

  it('AC-4: a current TOTP completes the challenge with both session tokens', async () => {
    const { challengeToken } = await challenge();
    const result = data<Pair>(await complete({ challengeToken, '2fa': authenticator.generate(secret) }).expect(200));
    expect(result).toMatchObject({ accessToken: expect.any(String), refreshToken: expect.any(String) });
    await request(app.getHttpServer()).get('/api/auth/me').set('Authorization', `Bearer ${result.accessToken}`).expect(200);
    expect(await sessions()).toBe(1);
  });

  it('AC-5: the completion user-agent is persisted on the session', async () => {
    const { challengeToken } = await challenge();
    data<Pair>(await complete({ challengeToken, '2fa': authenticator.generate(secret) }).set('user-agent', 'koda-2fa-test/1.0').expect(200));
    expect(await db.authSession.findFirstOrThrow({ where: { userId } })).toMatchObject({ userAgent: 'koda-2fa-test/1.0' });
  });

  it('AC-6: an unused recovery code completes sign-in and marks the code used', async () => {
    const { challengeToken } = await challenge();
    const result = data<Pair>(await complete({ challengeToken, recoveryCode: recoveryCodes[0] }).expect(200));
    expect(result.accessToken).toEqual(expect.any(String));
    const code = await db.twoFactorRecoveryCode.findUniqueOrThrow({ where: { userId_codeHash: { userId, codeHash: hashRecoveryCode(recoveryCodes[0]) } } });
    expect(code.usedAt).toBeInstanceOf(Date);
  });

  it('AC-1: a spent recovery code is rejected on a new challenge without issuing another session', async () => {
    await complete({ challengeToken: (await challenge()).challengeToken, recoveryCode: recoveryCodes[0] }).expect(200);
    resetThrottle(app);
    const response = await complete({ challengeToken: (await challenge()).challengeToken, recoveryCode: recoveryCodes[0] }).expect(403);
    expect(response.body.ret).toBe(40006);
    expect(await sessions()).toBe(1);
  });

  it('AC-2: recoveryCode and 2fa together are refused without calling consume or spending the recovery code', async () => {
    const { challengeToken } = await challenge();
    const consume = vi.spyOn(app.get(RecoveryCodeService), 'consume');
    try {
      const response = await complete({ challengeToken, recoveryCode: recoveryCodes[0], '2fa': authenticator.generate(secret) }).expect(403);
      expect(response.body.ret).toBe(40006);
      expect(await sessions()).toBe(0);
      expect(consume).not.toHaveBeenCalled();
      const code = await db.twoFactorRecoveryCode.findUniqueOrThrow({ where: { userId_codeHash: { userId, codeHash: hashRecoveryCode(recoveryCodes[0]) } } });
      expect(code.usedAt).toBeNull();
    } finally {
      consume.mockRestore();
    }
  });

  it('AC-3: an empty recovery code is refused without calling consume', async () => {
    const { challengeToken } = await challenge();
    const consume = vi.spyOn(app.get(RecoveryCodeService), 'consume');
    try {
      const response = await complete({ challengeToken, recoveryCode: '' }).expect(403);
      expect(response.body.ret).toBe(40006);
      expect(await sessions()).toBe(0);
      expect(consume).not.toHaveBeenCalled();
    } finally {
      consume.mockRestore();
    }
  });

  it('AC-4: a blank recovery code is refused without calling consume', async () => {
    const { challengeToken } = await challenge();
    const consume = vi.spyOn(app.get(RecoveryCodeService), 'consume');
    try {
      const response = await complete({ challengeToken, recoveryCode: '   ' }).expect(403);
      expect(response.body.ret).toBe(40006);
      expect(await sessions()).toBe(0);
      expect(consume).not.toHaveBeenCalled();
    } finally {
      consume.mockRestore();
    }
  });

  it.each([
    ['null', null],
    ['numeric', 1234567890],
  ])('AC-12: a %s recovery code is refused without calling consume', async (_description, recoveryCode) => {
    const { challengeToken } = await challenge();
    const consume = vi.spyOn(app.get(RecoveryCodeService), 'consume');
    try {
      const response = await complete({ challengeToken, recoveryCode }).expect(403);
      expect(response.body.ret).toBe(40006);
      expect(await sessions()).toBe(0);
      expect(consume).not.toHaveBeenCalled();
    } finally {
      consume.mockRestore();
    }
  });

  it('AC-5: malformed recovery code is refused before the recovery store is called', async () => {
    const { challengeToken } = await challenge();
    const consume = vi.spyOn(app.get(RecoveryCodeService), 'consume');
    try {
      const response = await complete({ challengeToken, recoveryCode: 'not-a-code' }).expect(403);
      expect(response.body.ret).toBe(40006);
      expect(await sessions()).toBe(0);
      expect(consume).not.toHaveBeenCalled();
    } finally {
      consume.mockRestore();
    }
  });

  it.each([
    ['nine normalized characters', 'ABCDEFGH-I'],
    ['eleven normalized characters', 'ABCDE-FGHIJK'],
    ['ten characters containing a non-base32 digit', 'ABCD1-FGHIJ'],
  ])('AC-6: %s is refused before the recovery store is called', async (_description, recoveryCode) => {
    const { challengeToken } = await challenge();
    const consume = vi.spyOn(app.get(RecoveryCodeService), 'consume');
    try {
      const response = await complete({ challengeToken, recoveryCode }).expect(403);
      expect(response.body.ret).toBe(40006);
      expect(await sessions()).toBe(0);
      expect(consume).not.toHaveBeenCalled();
    } finally {
      consume.mockRestore();
    }
  });

  it('AC-7: an unknown well-formed recovery code is refused', async () => {
    const { challengeToken } = await challenge();
    const unknownCode = generateRecoveryCodes().find(code => !recoveryCodes.includes(code));
    if (unknownCode === undefined) throw new Error('Expected a generated code not provisioned for this account');
    expect(unknownCode).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    const response = await complete({ challengeToken, recoveryCode: unknownCode }).expect(403);
    expect(response.body.ret).toBe(40006);
    expect(await sessions()).toBe(0);
  });

  it("AC-8: another account's unused recovery code is refused", async () => {
    const other = await db.user.create({ data: {
      email: `${randomUUID()}@two-factor.test`, name: 'Other user', passwordHash,
    } });
    const otherCode = generateRecoveryCodes()[0];
    await db.twoFactorRecoveryCode.create({ data: { userId: other.id, codeHash: hashRecoveryCode(otherCode) } });
    const { challengeToken } = await challenge();
    const response = await complete({ challengeToken, recoveryCode: otherCode }).expect(403);
    expect(response.body.ret).toBe(40006);
    expect(await sessions()).toBe(0);
  });

  it('AC-9: no code answers 403/40005', async () => {
    const { challengeToken } = await challenge();
    const response = await complete({ challengeToken }).expect(403);
    expect(response.body.ret).toBe(40005);
    expect(await sessions()).toBe(0);
  });

  it('AC-10: a TOTP already used on another challenge is refused as replay', async () => {
    const totp = authenticator.generate(secret);
    await complete({ challengeToken: (await challenge()).challengeToken, '2fa': totp }).expect(200);
    resetThrottle(app);
    const response = await complete({ challengeToken: (await challenge()).challengeToken, '2fa': totp }).expect(403);
    expect(response.body.ret).toBe(40006);
    expect(await sessions()).toBe(1);
  });

  it('AC-11: recovery store failure answers 503/40009 without issuing a session', async () => {
    const { challengeToken } = await challenge();
    const consume = vi.spyOn(app.get(RecoveryCodeService), 'consume').mockRejectedValueOnce(new Error('store unavailable'));
    try {
      const response = await complete({ challengeToken, recoveryCode: recoveryCodes[0] }).expect(503);
      expect(response.body.ret).toBe(40009);
      expect(await sessions()).toBe(0);
    } finally {
      consume.mockRestore();
    }
  });

  it('#572: a TOTP replay-store failure answers 503/40009 without issuing a session', async () => {
    const { challengeToken } = await challenge();
    const consume = vi.spyOn(app.get(PrismaTotpReplayStore), 'consume').mockRejectedValueOnce(new Error('store unavailable'));
    try {
      const response = await complete({ challengeToken, '2fa': authenticator.generate(secret) }).expect(503);
      expect(response.body.ret).toBe(40009);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(await sessions()).toBe(0);
    } finally {
      consume.mockRestore();
    }
  });

  it('AC-7: a completed challenge cannot issue another session even with a fresh TOTP', async () => {
    const { challengeToken } = await challenge();
    await complete({ challengeToken, '2fa': authenticator.generate(secret) }).expect(200);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 30_000);
    resetThrottle(app);
    await complete({ challengeToken, '2fa': authenticator.generate(secret) }).expect(401);
    expect(await sessions()).toBe(1);
  });

  it('AC-8: five wrong codes exhaust the challenge and a sixth valid code answers 401', async () => {
    const { challengeToken } = await challenge();
    for (let attempt = 0; attempt < 5; attempt++) {
      resetThrottle(app);
      const response = await complete({ challengeToken, '2fa': wrongCode() }).expect(403);
      expect(response.body.ret).toBe(40006);
    }
    expect(await db.twoFactorChallenge.findUniqueOrThrow({ where: { tokenHash: hashChallengeToken(challengeToken) } })).toMatchObject({ attempts: 5 });
    resetThrottle(app);
    await complete({ challengeToken, '2fa': authenticator.generate(secret) }).expect(401);
    expect(await sessions()).toBe(0);
  });

  it('AC-9: an expired challenge answers 401', async () => {
    const { challengeToken } = await challenge();
    await db.twoFactorChallenge.update({ where: { tokenHash: hashChallengeToken(challengeToken) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await complete({ challengeToken, '2fa': authenticator.generate(secret) }).expect(401);
    expect(await sessions()).toBe(0);
  });

  it('AC-10: an unknown challenge answers 401 with the localized expired-step message', async () => {
    const response = await complete({ challengeToken: randomUUID(), '2fa': authenticator.generate(secret) }).expect(401);
    expect(response.body.message).toBe('Your sign-in step has expired; sign in again');
    expect(await sessions()).toBe(0);
  });

  it('AC-11: a wrong TOTP answers 403/40006 and issues no session', async () => {
    const { challengeToken } = await challenge();
    const response = await complete({ challengeToken, '2fa': wrongCode() }).expect(403);
    expect(response.body.ret).toBe(40006);
    expect(await sessions()).toBe(0);
  });

  it('AC-12: changing the password between steps fences out the session', async () => {
    const { challengeToken } = await challenge();
    await db.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash('changed-password', 4) } });
    await complete({ challengeToken, '2fa': authenticator.generate(secret) }).expect(401);
    expect(await sessions()).toBe(0);
  });

  it('AC-13: disabling the user between steps refuses sign-in', async () => {
    const { challengeToken } = await challenge();
    await db.user.update({ where: { id: userId }, data: { disabled: true } });
    await complete({ challengeToken, '2fa': authenticator.generate(secret) }).expect(401);
    expect(await sessions()).toBe(0);
  });

  it('AC-14: factor deletion between steps answers 403/40008 and issues no session', async () => {
    const { challengeToken } = await challenge();
    await db.userTwoFactor.delete({ where: { userId } });
    const response = await complete({ challengeToken, recoveryCode: recoveryCodes[0] }).expect(403);
    expect(response.body.ret).toBe(40008);
    expect(await sessions()).toBe(0);
  });

  it('AC-15: an enrollment challenge cannot complete the sign-in route', async () => {
    const issued = await withTestActor({ type: 'SYSTEM', id: 'seed' }, () => app.get(PrismaTwoFactorChallengeStore).issue(userId, {
      kind: 'enrollment',
      ttlSeconds: CHALLENGE_TTL_SECONDS,
      binding: passwordFingerprint(passwordHash),
    }));
    await complete({ challengeToken: issued.token, '2fa': authenticator.generate(secret) }).expect(401);
    expect(await sessions()).toBe(0);
  });

  it('concurrent valid recovery-code requests can spend a sign-in challenge only once', async () => {
    const { challengeToken } = await challenge();
    const results = await Promise.all(recoveryCodes.slice(0, 2).map(recoveryCode => complete({ challengeToken, recoveryCode })));
    expect(results.map(result => result.status).sort()).toEqual([200, 401]);
    expect(await sessions()).toBe(1);
  });
});
