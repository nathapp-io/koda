import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { PrismaTwoFactorChallengeStore, CHALLENGE_TTL_SECONDS, hashChallengeToken, passwordFingerprint } from '../../../src/auth/two-factor/two-factor-challenge.store';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { PrismaTotpReplayStore } from '../../../src/auth/two-factor/prisma-totp-replay.store';

/**
 * account-2fa US-008 — enrollment at sign-in while the instance requires a second factor.
 *
 * Every case goes through the booted API (real guards, pipes, filters and i18n), because the story is
 * the interaction of three things a unit test cannot show together: the login branch that answers an
 * enrollment challenge, the two enrollment routes' shared challenge budget, and the session fence that
 * refuses a sign-in whose password changed in between.
 *
 * The encryption key is read once at boot, so AC-14 needs its own application: the file boots one app
 * with `TWO_FACTOR_ENCRYPTION_KEY` set and a second one with it unset, each with its own database reset.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/two-factor-enrollment-login.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;

/** A valid 64-hex master key, the shape `env.validation.ts` accepts. */
const MASTER_KEY = '0123456789abcdef'.repeat(4);
const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';
/** The instance setting row: one row, id `default`, never inserted by a migration. */
const SETTING_ID = 'default';

/** The two login answers: an enrollment challenge, or a session. */
interface Challenge {
  twoFactorRequired: true;
  enrollmentRequired: boolean;
  challengeToken: string;
  expiresAt: string;
}
interface Pair {
  accessToken: string;
  refreshToken: string;
}
/** The pending enrollment a setup answers, and the completed one an enroll answers. */
interface Setup {
  secret: string;
  otpauthUrl: string;
  qrCodeDataUrl: string;
}
type Enrolled = Pair & { recoveryCodes: string[] };

/** Boots the API with `TWO_FACTOR_ENCRYPTION_KEY` holding `key` (or with it deleted), then restores it. */
async function bootWith(encryptionKey: string | undefined): Promise<NathApplication> {
  const previous = process.env[KEY_VARIABLE];
  if (encryptionKey === undefined) delete process.env[KEY_VARIABLE];
  else process.env[KEY_VARIABLE] = encryptionKey;
  try {
    return await bootHttpApp({ registrationEnabled: false, ownerEmail: null });
  } finally {
    if (previous === undefined) delete process.env[KEY_VARIABLE];
    else process.env[KEY_VARIABLE] = previous;
  }
}

describeDb('enrollment at sign-in with the encryption key set (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let passwordHash: string;

  const login = () => request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD });
  const setup = (challengeToken: string) => request(server).post('/api/auth/login/2fa/setup').send({ challengeToken });
  const enroll = (body: object) => request(server).post('/api/auth/login/2fa/enroll').send(body);
  const sessions = () => db.authSession.count({ where: { userId } });
  const factor = () => db.userTwoFactor.findUnique({ where: { userId } });
  const challenge = async (): Promise<Challenge> => {
    const result = data<Challenge>(await login().expect(200));
    expect(result.twoFactorRequired).toBe(true);
    expect(result.challengeToken).toEqual(expect.any(String));
    return result;
  };
  const enrollmentChallenge = async (): Promise<Challenge> => {
    const result = await challenge();
    expect(result.enrollmentRequired).toBe(true);
    return result;
  };
  /** The instance policy, written straight to its one row: the routes that change it are US-007's. */
  const requireEnrollment = (on: boolean) => db.instanceSecuritySetting.upsert({
    where: { id: SETTING_ID },
    create: { id: SETTING_ID, requireTwoFactor: on },
    update: { requireTwoFactor: on },
  });
  /** Turns 2FA on for the fixture user the way US-002/US-003 leave it: an enabled, sealed secret. */
  const enableFactor = async (): Promise<string> => {
    const secret = authenticator.generateSecret();
    await db.userTwoFactor.create({
      data: { userId, secretEncrypted: encryptToken(secret, MASTER_KEY), enabledAt: new Date() },
    });
    return secret;
  };
  /** A sign-in challenge (the other kind), minted by the store the way `POST /auth/login` mints it. */
  const signInChallenge = async (): Promise<string> => {
    const issued = await withTestActor(
      { type: 'SYSTEM', id: 'seed' },
      () => app.get(PrismaTwoFactorChallengeStore).issue(userId, {
        kind: 'signIn',
        ttlSeconds: CHALLENGE_TTL_SECONDS,
        binding: passwordFingerprint(passwordHash),
      }),
    );
    return issued.token;
  };
  /** The stored row of a presented token: only its hash is written, so this is how a test reads its budget. */
  const challengeRow = (token: string) =>
    db.twoFactorChallenge.findUniqueOrThrow({ where: { tokenHash: hashChallengeToken(token) } });

  beforeAll(async () => {
    await resetDb();
    app = await bootWith(MASTER_KEY);
    server = app.getHttpServer();
    db = fixtureDb(app);
    await expectGuardActive(app);
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    resetThrottle(app);
    await db.instanceSecuritySetting.deleteMany();
    email = `${randomUUID()}@enrollment.test`;
    passwordHash = await bcrypt.hash(TEST_PASSWORD, 4);
    const user = await db.user.create({ data: { email, name: 'Enrollment user', passwordHash } });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
  });

  it('AC-1: enforcement answers an enrollment challenge with no tokens and no session', async () => {
    await requireEnrollment(true);

    const result = await enrollmentChallenge();

    expect(result).not.toHaveProperty('accessToken');
    expect(result).not.toHaveProperty('refreshToken');
    expect(await sessions()).toBe(0);
    expect((await factor())?.enabledAt ?? null).toBeNull();
  });

  it('AC-2: with enforcement off the same user signs in with an access token', async () => {
    await requireEnrollment(false);

    const result = data<Pair>(await login().expect(200));

    expect(result.accessToken).toEqual(expect.any(String));
    expect(await sessions()).toBe(1);
  });

  it('AC-3: a user who already has 2FA on is asked for a code, not for enrollment', async () => {
    await enableFactor();
    await requireEnrollment(true);

    const result = await challenge();

    expect(result.enrollmentRequired).toBe(false);
  });

  it('AC-4: setup with an enrollment challenge answers the secret, the URI and the QR code', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();

    const result = data<Setup>(await setup(challengeToken).expect(200));

    expect(result.secret).toEqual(expect.any(String));
    expect(result.otpauthUrl).toContain('otpauth://totp/');
    expect(result.qrCodeDataUrl).toContain('data:image/png;base64,');
    expect((await factor())?.enabledAt ?? null).toBeNull();
  });

  it('AC-5: enroll with a TOTP of the setup secret answers a session and ten recovery codes', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();
    const { secret } = data<Setup>(await setup(challengeToken).expect(200));

    const result = data<Enrolled>(await enroll({ challengeToken, '2fa': authenticator.generate(secret) }).expect(200));

    expect(result.accessToken).toEqual(expect.any(String));
    expect(result.refreshToken).toEqual(expect.any(String));
    expect(result.recoveryCodes).toHaveLength(10);
    await request(server).get('/api/auth/me').set('Authorization', `Bearer ${result.accessToken}`).expect(200);
  });

  it('#572: a TOTP replay-store failure answers 503/40009, issues no session and leaves enabledAt null', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();
    const { secret } = data<Setup>(await setup(challengeToken).expect(200));
    const consume = vi.spyOn(app.get(PrismaTotpReplayStore), 'consume').mockRejectedValueOnce(new Error('store unavailable'));
    try {
      const response = await enroll({ challengeToken, '2fa': authenticator.generate(secret) }).expect(503);
      expect(response.body.ret).toBe(40009);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(await sessions()).toBe(0);
      expect((await factor())?.enabledAt ?? null).toBeNull();
    } finally {
      consume.mockRestore();
    }
  });

  it('AC-6: the completed enrollment sets enabledAt on the user factor row', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();
    const { secret } = data<Setup>(await setup(challengeToken).expect(200));

    await enroll({ challengeToken, '2fa': authenticator.generate(secret) }).expect(200);

    const row = await factor();
    expect(row).not.toBeNull();
    expect(row?.enabledAt).toBeInstanceOf(Date);
  });

  it('AC-7: a wrong code answers 403/40006 and leaves enabledAt null', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();
    await setup(challengeToken).expect(200);

    const response = await enroll({ challengeToken, '2fa': 'not-a-totp' }).expect(403);

    expect(response.body.ret).toBe(40006);
    expect((await factor())?.enabledAt ?? null).toBeNull();
    expect(await sessions()).toBe(0);
  });

  it('AC-8: enroll before setup answers 409 and writes no factor', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();

    const response = await enroll({ challengeToken, '2fa': '123456' }).expect(409);

    expect(response.body.message).toBe('Start two-factor setup first');
    expect(await factor()).toBeNull();
    expect(await sessions()).toBe(0);
  });

  it('AC-9: setup refuses a sign-in (non-enrollment) challenge with 401', async () => {
    await requireEnrollment(true);
    const challengeToken = await signInChallenge();

    await setup(challengeToken).expect(401);

    expect(await factor()).toBeNull();
  });

  it('US-001 AC-11: a sign-in challenge presented to setup answers 401 and keeps its attempt budget', async () => {
    await requireEnrollment(true);
    const challengeToken = await signInChallenge();

    await setup(challengeToken).expect(401);

    // The claim is filtered by kind, so the refused presentation is not even counted: the sign-in
    // challenge's budget is untouched, and the enrollment route cannot be used to burn it.
    expect((await challengeRow(challengeToken)).attempts).toBe(0);
  });

  it('AC-10: a challenge that already completed cannot enroll again', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();
    const { secret } = data<Setup>(await setup(challengeToken).expect(200));
    await enroll({ challengeToken, '2fa': authenticator.generate(secret) }).expect(200);
    const issued = await sessions();

    resetThrottle(app);
    await enroll({ challengeToken, '2fa': authenticator.generate(secret) }).expect(401);

    expect(await sessions()).toBe(issued);
  });

  it('AC-11: a password change between the two steps answers 401 and writes no session', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();
    const { secret } = data<Setup>(await setup(challengeToken).expect(200));
    await db.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash('changed-password', 4) } });

    await enroll({ challengeToken, '2fa': authenticator.generate(secret) }).expect(401);

    expect(await sessions()).toBe(0);
    // Branch fix B2: the stale challenge must not change the account's factor state either. The pending
    // enrollment stays pending, no recovery code is issued, and the challenge is not spent by the refusal.
    const row = await factor();
    expect(row).not.toBeNull();
    expect(row?.enabledAt).toBeNull();
    expect(await db.twoFactorRecoveryCode.count({ where: { userId } })).toBe(0);
    expect(await db.twoFactorChallenge.count({ where: { userId, consumedAt: { not: null } } })).toBe(0);
  });

  it('R8: setup with a challenge minted before a password change answers 401 and keeps the pending secret', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();
    const { secret } = data<Setup>(await setup(challengeToken).expect(200));
    const before = await factor();
    await db.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash('changed-password', 4) } });

    await setup(challengeToken).expect(401);

    // The stale challenge must not replace the real user's pending secret.
    const after = await factor();
    expect(after?.secretEncrypted).toBe(before?.secretEncrypted);
    expect(secret).toEqual(expect.any(String));
  });

  it('AC-12: the enrollment audits one two-factor enabled entry attributed to the user', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();
    const { secret } = data<Setup>(await setup(challengeToken).expect(200));

    await enroll({ challengeToken, '2fa': authenticator.generate(secret) }).expect(200);

    const entries = await db.auditEntry.findMany({ where: { key: 'auth.twoFactor.manage', resourceId: userId } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'auth.twoFactor.manage',
      resourceType: 'user',
      resourceId: userId,
      projectId: null,
      summary: 'two-factor enabled',
      actorType: 'USER',
      actorId: userId,
    });
  });

  it('AC-13: five setup calls spend the challenge, so a valid enroll then answers 401', async () => {
    await requireEnrollment(true);
    const { challengeToken } = await enrollmentChallenge();

    let secret = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      resetThrottle(app);
      secret = data<Setup>(await setup(challengeToken).expect(200)).secret;
    }

    resetThrottle(app);
    await enroll({ challengeToken, '2fa': authenticator.generate(secret) }).expect(401);

    expect((await factor())?.enabledAt ?? null).toBeNull();
    expect(await sessions()).toBe(0);
  });
});

describeDb('enrollment at sign-in without the encryption key (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;

  beforeAll(async () => {
    await resetDb();
    app = await bootWith(undefined);
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    resetThrottle(app);
    await db.instanceSecuritySetting.deleteMany();
    email = `${randomUUID()}@enrollment-no-key.test`;
    const user = await db.user.create({
      data: { email, name: 'No key user', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
  });

  it('AC-14: enforcement with the key unset still issues a session to a user without 2FA', async () => {
    await db.instanceSecuritySetting.upsert({
      where: { id: SETTING_ID },
      create: { id: SETTING_ID, requireTwoFactor: true },
      update: { requireTwoFactor: true },
    });
    // The skip is the point of the AC: enforcement is on and the key is gone, so the requirement is
    // dropped with a warning instead of an enrollment nobody could complete.
    const warn = vi.mocked(Logger.prototype.warn);
    warn.mockClear();

    const result = data<Pair>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));

    expect(result.accessToken).toEqual(expect.any(String));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('TWO_FACTOR_ENCRYPTION_KEY'));
    expect(await db.authSession.count({ where: { userId } })).toBe(1);
    expect(await db.userTwoFactor.findUnique({ where: { userId } })).toBeNull();
    expect(await db.twoFactorChallenge.count({ where: { userId } })).toBe(0);
  });
});
