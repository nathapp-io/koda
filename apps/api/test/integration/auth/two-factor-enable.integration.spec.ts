import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { hashRecoveryCode } from '@nathapp/nestjs-auth-2fa';
import { PrismaTwoFactorChallengeStore } from '../../../src/auth/two-factor/two-factor-challenge.store';
import { PrismaTwoFactorRepository } from '../../../src/auth/two-factor/prisma-two-factor.repository';
import { PrismaTotpReplayStore } from '../../../src/auth/two-factor/prisma-totp-replay.store';
import { PrismaAuthRepository } from '../../../src/auth/prisma-auth.repository';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { backendPid, waitForBlockedWrite } from '../../helpers/wait-for-blocked-write';

/**
 * account-2fa US-003 — completing an enrollment, on real PostgreSQL.
 *
 * Every case goes through the booted API (real guards, pipes, filters and i18n) and a real authenticator:
 * the codes come from `otplib`, the same library the module verifies with. The encryption key is read once
 * at boot, so the app is booted with it set — enable cannot be reached without a readable pending secret.
 *
 * The two concurrent cases are the point of the story: two requests may both pass the pending-state check
 * and both present a valid code, so the conditional `enabledAt` write is what decides the winner, and the
 * loser must leave the winner's recovery codes exactly as they were.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/two-factor-enable.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;

/** A valid 64-hex master key, the shape `env.validation.ts` accepts. */
const MASTER_KEY = '0123456789abcdef'.repeat(4);
const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';
/** One TOTP step of the module's options: `step` 30 s, `window` 1 either way. */
const TOTP_STEP_MS = 30_000;
/** The printed form of a recovery code: five base32 characters, a dash, five more. */
const CODE_PATTERN = /^[A-Z2-7]{5}-[A-Z2-7]{5}$/;

type Pair = { accessToken: string; refreshToken: string };
type SetupBody = { secret: string; otpauthUrl: string; qrCodeDataUrl: string };
type EnableBody = { recoveryCodes: string[] };

/** Runs `draw` with the clock frozen, so the code it returns belongs to a step the test picks. */
function withFrozenClock<T>(offsetMs: number, draw: () => T): T {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + offsetMs);
    return draw();
  } finally {
    vi.useRealTimers();
  }
}

/** Two codes of adjacent steps, both inside the accepted window (±1 step) of the real clock. */
function adjacentStepCodes(secret: string): [string, string] {
  const first = withFrozenClock(0, () => authenticator.generate(secret));
  const second = withFrozenClock(TOTP_STEP_MS, () => authenticator.generate(secret));
  return [first, second];
}

/** A code from three steps ahead: outside the ±1 window, so verification always refuses it. */
function outOfWindowCode(secret: string): string {
  return withFrozenClock(3 * TOTP_STEP_MS, () => authenticator.generate(secret));
}

/** Boots the API with `TWO_FACTOR_ENCRYPTION_KEY` set to `key`, then restores the variable. */
async function bootWithKey(key: string): Promise<NathApplication> {
  const previous = process.env[KEY_VARIABLE];
  process.env[KEY_VARIABLE] = key;
  try {
    return await bootHttpApp({ registrationEnabled: false });
  } finally {
    if (previous === undefined) delete process.env[KEY_VARIABLE];
    else process.env[KEY_VARIABLE] = previous;
  }
}

describeDb('account 2FA enable (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let pair: Pair;

  const login = async (): Promise<Pair> =>
    data<Pair>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));
  const auth = (token: string = pair.accessToken) => ({ Authorization: `Bearer ${token}` });

  const setup = (token?: string) =>
    request(server).post('/api/auth/2fa/setup').set(auth(token)).send({ password: TEST_PASSWORD });
  const enable = (code: string, token?: string) =>
    request(server).post('/api/auth/2fa/enable').set(auth(token)).send({ '2fa': code });
  const status = (token?: string) => request(server).get('/api/auth/2fa').set(auth(token));
  const me = (token: string) => request(server).get('/api/auth/me').set('Authorization', `Bearer ${token}`);

  const row = () => db.userTwoFactor.findUnique({ where: { userId } });
  const recoveryCodes = () => db.twoFactorRecoveryCode.findMany({ where: { userId } });
  /** The stored hashes, sorted, so they compare with the returned codes regardless of insert order. */
  const storedHashes = async (): Promise<string[]> =>
    (await recoveryCodes()).map(({ codeHash }) => codeHash).sort();
  const enableEntries = () =>
    db.auditEntry.findMany({ where: { key: 'auth.twoFactor.manage', resourceId: userId } });

  /** A fresh enrollment: the setup answer's secret, which the caller then proves with a code. */
  const enrol = async (): Promise<string> => data<SetupBody>(await setup().expect(200)).secret;

  beforeAll(async () => {
    await resetDb();
    app = await bootWithKey(MASTER_KEY);
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    // Login and the two POSTs share two throttle counters; every case signs in again.
    resetThrottle(app);
    // Enforcement belongs to the cases that stage a sign-in enrollment; every other case signs in with
    // the password only, so the setting never leaks between cases.
    await db.instanceSecuritySetting.deleteMany();
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'Two Factor User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
    pair = await login();
  });

  it('AC-1: enable answers 200 with ten distinct XXXXX-XXXXX recovery codes', async () => {
    const secret = await enrol();

    const response = await enable(authenticator.generate(secret)).expect(200);

    const codes = data<EnableBody>(response).recoveryCodes;
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(CODE_PATTERN);
  });

  it('AC-2: enable sets the row’s enabledAt and keeps the enrolled secret', async () => {
    const secret = await enrol();
    const sealed = (await row())?.secretEncrypted;

    await enable(authenticator.generate(secret)).expect(200);

    const stored = await row();
    expect(stored?.enabledAt).toBeInstanceOf(Date);
    // The enrollment the code proved is the one that stays sealed in the row.
    expect(stored?.secretEncrypted).toBe(sealed);
  });

  it('AC-3: enable stores ten unused hashes of exactly the returned codes', async () => {
    const secret = await enrol();

    const codes = data<EnableBody>(await enable(authenticator.generate(secret)).expect(200)).recoveryCodes;

    const rows = await recoveryCodes();
    expect(rows).toHaveLength(10);
    expect(rows.map(({ codeHash }) => codeHash).sort()).toEqual(codes.map((code) => hashRecoveryCode(code)).sort());
    expect(rows.every(({ usedAt }) => usedAt === null)).toBe(true);
  });

  it('AC-4: the status answers enabled true and ten recovery codes remaining', async () => {
    const secret = await enrol();
    await enable(authenticator.generate(secret)).expect(200);

    const response = await status().expect(200);

    // `required` is US-007's instance setting; this app never turned it on.
    expect(data(response)).toEqual({ enabled: true, available: true, required: false, recoveryCodesRemaining: 10 });
  });

  it('#572: a TOTP replay-store failure answers 503 40009 and leaves the enrollment pending', async () => {
    const secret = await enrol();
    const consume = vi.spyOn(app.get(PrismaTotpReplayStore), 'consume').mockRejectedValueOnce(new Error('store unavailable'));
    try {
      const response = await enable(authenticator.generate(secret)).expect(503);
      expect(response.body.ret).toBe(40009);
      expect(consume).toHaveBeenCalledTimes(1);
      expect((await row())?.enabledAt ?? null).toBeNull();
      expect(await recoveryCodes()).toHaveLength(0);
    } finally {
      consume.mockRestore();
    }
  });

  it('AC-5: a code outside the window answers 403 40006 and leaves the enrollment pending', async () => {
    const secret = await enrol();

    const response = await enable(outOfWindowCode(secret)).expect(403);

    expect(response.body).toMatchObject({ ret: 40006, message: 'The two-factor code is incorrect' });
    expect((await row())?.enabledAt).toBeNull();
    expect(await recoveryCodes()).toEqual([]);
  });

  it('AC-6: enable without a prior setup answers 409 twoFactorNotSetUp', async () => {
    const response = await enable('123456').expect(409);

    expect(response.body).toMatchObject({ ret: 409, message: 'Start two-factor setup first' });
    expect(await row()).toBeNull();
  });

  it('AC-7: enable for a user whose 2FA is already on answers 409 and keeps the recovery codes', async () => {
    const secret = await enrol();
    const first = data<EnableBody>(await enable(authenticator.generate(secret)).expect(200)).recoveryCodes;
    const before = await storedHashes();

    const response = await enable(authenticator.generate(secret)).expect(409);

    expect(response.body).toMatchObject({ ret: 409, message: 'Two-factor authentication is already on' });
    expect(await storedHashes()).toEqual(before);
    expect(await storedHashes()).toEqual(first.map((code) => hashRecoveryCode(code)).sort());
  });

  it('AC-8: two concurrent enables with adjacent-step codes answer one 200 and one 409', async () => {
    const secret = await enrol();
    const [code, nextCode] = adjacentStepCodes(secret);

    const responses = await Promise.all([enable(code), enable(nextCode)]);

    expect(responses.map(({ status: code }) => code).sort()).toEqual([200, 409]);
    expect((await row())?.enabledAt).toBeInstanceOf(Date);
  });

  it('AC-9: after the concurrent enables only the winner’s codes are stored', async () => {
    const secret = await enrol();
    const [code, nextCode] = adjacentStepCodes(secret);

    const responses = await Promise.all([enable(code), enable(nextCode)]);

    const winner = responses.find(({ status: code }) => code === 200);
    expect(winner).toBeDefined();
    const codes = data<EnableBody>(winner as request.Response).recoveryCodes;
    expect(await storedHashes()).toEqual(codes.map((code) => hashRecoveryCode(code)).sort());
  });

  it('AC-10: enable records one audit entry with the manage key and the account as its resource', async () => {
    const secret = await enrol();
    await enable(authenticator.generate(secret)).expect(200);

    const entries = await enableEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'auth.twoFactor.manage',
      resourceType: 'user',
      resourceId: userId,
      projectId: null,
      summary: 'two-factor enabled',
      actorType: 'USER',
      actorId: userId,
      origin: 'rest',
    });
  });

  it('AC-12: enabling leaves another session of the same user signed in', async () => {
    const secret = await enrol();
    const otherSession = await login();
    await me(otherSession.accessToken).expect(200);

    await enable(authenticator.generate(secret)).expect(200);

    await me(otherSession.accessToken).expect(200);
  });

  it('D-5: a password login that loses the user lock to enable requires a code and writes no session', async () => {
    const secret = await enrol();
    const repo = app.get(PrismaAuthRepository, { strict: false });
    const lockUser = repo.lockUser.bind(repo);
    let announce!: () => void;
    let release!: () => void;
    const reachedLock = new Promise<void>((resolve) => { announce = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Stop login immediately before its user lock. Enable commits first, so login must re-read
    // the factor under that lock, not carry a pre-activation decision into session creation.
    const spy = vi.spyOn(repo, 'lockUser').mockImplementationOnce(async (id) => {
      announce();
      await gate;
      return await lockUser(id);
    });
    const before = await db.authSession.count({ where: { userId } });
    const signingIn = (async () => await request(server).post('/api/auth/login')
      .send({ email, password: TEST_PASSWORD }))();
    try {
      await reachedLock;
      await enable(authenticator.generate(secret)).expect(200);
      release();
      const response = await signingIn;
      expect(response.status).toBe(200);
      expect(data(response)).toMatchObject({ twoFactorRequired: true, enrollmentRequired: false });
      expect(data(response)).not.toHaveProperty('accessToken');
      expect(await db.authSession.count({ where: { userId } })).toBe(before);
      await me(pair.accessToken).expect(200);
    } finally {
      release();
      await signingIn;
      spy.mockRestore();
    }
  });

  it('B7: an account-page enable racing an enrollment answers one 200 and one 409, never a database error', async () => {
    const secret = await enrol();
    // Two codes of adjacent steps: one activation claims one step, and the replay store refuses the other
    // path a second use of the same step.
    const [enableCode, enrollCode] = adjacentStepCodes(secret);

    // The instance now requires a second factor, so the same account's password sign-in answers an
    // enrollment challenge for the pending secret the account page just wrote.
    await db.instanceSecuritySetting.upsert({
      where: { id: 'default' }, create: { id: 'default', requireTwoFactor: true }, update: { requireTwoFactor: true },
    });
    resetThrottle(app);
    const challenge = data<{ challengeToken: string; enrollmentRequired: boolean }>(
      await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200),
    );
    expect(challenge.enrollmentRequired).toBe(true);

    // Hold the enrollment after it has taken the account row lock and before it activates anything: the
    // interleaving in which an activation that locked the factor row first would hold it while its
    // recovery-code insert waits for that row, and the enrollment waits for the factor — a deadlock
    // Postgres answers by aborting one transaction (branch fix B7).
    const challenges = app.get(PrismaTwoFactorChallengeStore, { strict: false });
    const announcement: { open?: () => void } = {};
    const opened = new Promise<void>((resolve) => { announcement.open = resolve; });
    const release: { lift?: () => void } = {};
    const gate = new Promise<void>((resolve) => { release.lift = resolve; });
    const consume = challenges.consume.bind(challenges);
    let holdingPid!: number;
    const spy = vi.spyOn(challenges, 'consume').mockImplementationOnce(async (id: string, now?: Date) => {
      holdingPid = await backendPid(db);
      announcement.open?.();
      await gate;
      return await consume(id, now);
    });

    try {
      const enrolling = (async () => await request(server).post('/api/auth/login/2fa/enroll')
        .send({ challengeToken: challenge.challengeToken, '2fa': enrollCode }))();
      await opened;
      const enabling = (async () => await enable(enableCode))();
      // Wait for the account page's activation to reach a lock rather than sleeping: under the fix it
      // waits for the account row the enrollment holds, and without the fix it waits inside its
      // recovery-code insert. Releasing only here is what stages the interleaving either way.
      await waitForBlockedWrite(db, holdingPid, enabling, 'the account-page enable');
      release.lift?.();

      const [enrollment, activation] = await Promise.all([enrolling, enabling]);

      // Both activate the same pending secret, so exactly one wins and the other is refused as a conflict:
      // never a 500 from a deadlock, which is what the factor-row-first order produced.
      expect([enrollment.status, activation.status].sort()).toEqual([200, 409]);
      const winner = enrollment.status === 200 ? data<EnableBody>(enrollment) : data<EnableBody>(activation);
      expect(await storedHashes()).toEqual(winner.recoveryCodes.map((code) => hashRecoveryCode(code)).sort());
      expect((await row())?.enabledAt).toBeInstanceOf(Date);
    }
    finally {
      release.lift?.();
      spy.mockRestore();
    }
  });

  it('B3: a pending secret replaced after verification is never activated', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    try {
      const first = await enrol();
      // The sealed secret the presented code would be verified against, read before the second setup.
      const verified = (await row())?.secretEncrypted;
      expect(verified).toEqual(expect.any(String));
      const staleCode = authenticator.generate(first);
      let second = '';
      let acceptedCodes: string[] = [];
      // Distinct secrets may still share a six-digit code. Keep the clock fixed and select a
      // replacement whose entire accepted window excludes the stale code before testing refusal.
      for (let attempt = 0; attempt < 10; attempt++) {
        resetThrottle(app);
        second = await enrol();
        acceptedCodes = [-1, 0, 1].map((step) =>
          authenticator.clone({ epoch: Date.now() + step * TOTP_STEP_MS }).generate(second));
        if (!acceptedCodes.includes(staleCode)) break;
      }
      expect(acceptedCodes).not.toContain(staleCode);
      expect(second).not.toBe(first);

      // The activation carries the secret the code proved; the row now holds another one, so it matches
      // nothing and leaves the replacement pending (branch fix B3).
      const repo = app.get(PrismaTwoFactorRepository, { strict: false });
      const changed = await withTestActor({ type: 'USER', id: userId },
        () => repo.enablePendingSetting(userId, verified as string));

      expect(changed).toBe(0);
      expect((await row())?.enabledAt).toBeNull();
      expect(await recoveryCodes()).toEqual([]);
      // The route refuses the stale authenticator instead of enabling it: the code is not a code of the
      // secret that is pending now.
      const response = await enable(staleCode).expect(403);
      expect(response.body).toMatchObject({ ret: 40006 });
      expect((await row())?.enabledAt).toBeNull();
      expect(await recoveryCodes()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
