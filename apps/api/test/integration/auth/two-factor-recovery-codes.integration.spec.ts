import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import type { IPrincipal } from '@nathapp/nestjs-auth';
import { NathApplication } from '@nathapp/nestjs-app';
import { hashRecoveryCode as coreHashRecoveryCode } from '@nathapp/nestjs-auth-2fa';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { generateRecoveryCodes, hashRecoveryCode } from '@nathapp/nestjs-auth-2fa';
import { RecoveryCodeService } from '../../../src/auth/two-factor/recovery-code.service';
import { TwoFactorModule } from '../../../src/auth/two-factor/two-factor.module';
import { TwoFactorService } from '../../../src/auth/two-factor/two-factor.service';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

/**
 * account-2fa US-004 — replacing recovery codes behind a password-and-code step-up, on real PostgreSQL.
 *
 * Every case goes through the booted API (real guards, pipes, filters, i18n and the Prisma write guard) and
 * a real authenticator, so what is exercised is the whole chain the account page uses: `RequiresGuard`, then
 * `CurrentPasswordGuard`, then `TwoFactorForceGuard` — which consumes a recovery code or delegates to the
 * library force guard — and then the regeneration itself.
 *
 * The enrolled account is seeded rather than enrolled through `POST /auth/2fa/enable`: the secret is the test's
 * (so the codes are the test's), the row is the shape an enable leaves behind, and the printed recovery codes
 * are known in the clear only here. The regeneration's own single-use rules are what the cases pin: a code
 * spent to authorize the request is marked used and kept, every other old code stops working, and exactly the
 * ten returned codes are usable.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/two-factor-recovery-codes.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;

/** A valid 64-hex master key, the shape `env.validation.ts` accepts. */
const MASTER_KEY = '0123456789abcdef'.repeat(4);
const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';
/** The printed form of a recovery code: five base32 characters, a dash, five more. */
const CODE_PATTERN = /^[A-Z2-7]{5}-[A-Z2-7]{5}$/;

type Pair = { accessToken: string; refreshToken: string };
type RecoveryCodesBody = { recoveryCodes: string[] };
type CodeRow = { codeHash: string; usedAt: Date | null };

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

describeDb('account 2FA recovery-code regeneration (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let pair: Pair;

  const login = async (): Promise<Pair> =>
    data<Pair>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));
  const auth = (token: string = pair.accessToken) => ({ Authorization: `Bearer ${token}` });

  const regenerate = (body: unknown, token?: string) =>
    request(server).post('/api/auth/2fa/recovery-codes').set(auth(token)).send(body);

  /**
   * A completed enrollment with a fresh secret: a new secret per case keeps the replay claims of one case
   * from refusing the code of another, since a claim is keyed by `sha256(secret):step`.
   */
  const enrol = async (): Promise<string> => {
    const secret = authenticator.generateSecret();
    await db.userTwoFactor.create({
      data: { userId, secretEncrypted: encryptToken(secret, MASTER_KEY), enabledAt: new Date() },
    });
    return secret;
  };

  /** The printed recovery codes of a set stored as their hashes, exactly as an enable leaves them. */
  const seedRecoveryCodes = async (): Promise<string[]> => {
    const codes = generateRecoveryCodes();
    await db.twoFactorRecoveryCode.createMany({
      data: codes.map((code) => ({ userId, codeHash: hashRecoveryCode(code) })),
    });
    return codes;
  };

  const codeRows = (): Promise<CodeRow[]> =>
    db.twoFactorRecoveryCode.findMany({ where: { userId }, select: { codeHash: true, usedAt: true } });
  /** The stored hashes, sorted, so they compare with a returned set regardless of insert order. */
  const storedHashes = async (): Promise<string[]> => (await codeRows()).map(({ codeHash }) => codeHash).sort();
  const codeRow = async (code: string): Promise<CodeRow | undefined> =>
    (await codeRows()).find(({ codeHash }) => codeHash === hashRecoveryCode(code));

  beforeAll(async () => {
    await resetDb();
    app = await bootWithKey(MASTER_KEY);
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    // Every case signs in again and the code route carries the login throttle: one per-IP counter would
    // otherwise 429 a case that makes two calls (spec: reset the throttle between repeated calls).
    resetThrottle(app);
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'Recovery Code User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
    pair = await login();
  });

  it('AC-5: a correct password and a current TOTP answer 200 with ten new codes', async () => {
    const secret = await enrol();

    const response = await regenerate({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);

    const codes = data<RecoveryCodesBody>(response).recoveryCodes;
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(CODE_PATTERN);
    // The set the client was handed is the set the account can use.
    expect(await storedHashes()).toEqual(codes.map((code) => hashRecoveryCode(code)).sort());
  });

  it('AC-6: after a regeneration a code from the set before it is refused with 403 and 40006', async () => {
    const secret = await enrol();
    const before = await seedRecoveryCodes();
    await regenerate({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);

    resetThrottle(app);
    const response = await regenerate({ password: TEST_PASSWORD, recoveryCode: before[0] }).expect(403);

    expect(response.body).toMatchObject({ ret: 40006, message: 'The two-factor code is incorrect' });
  });

  it('AC-7: a regeneration authorized by an unused recovery code answers 200 and leaves that code used', async () => {
    await enrol();
    const before = await seedRecoveryCodes();

    const response = await regenerate({ password: TEST_PASSWORD, recoveryCode: before[0] }).expect(200);

    const codes = data<RecoveryCodesBody>(response).recoveryCodes;
    expect(codes).toHaveLength(10);
    // The authorizing row survives the replacement with its used mark, and no other old code does.
    expect((await codeRow(before[0]))?.usedAt).toBeInstanceOf(Date);
    const rows = await codeRows();
    expect(rows).toHaveLength(11);
    expect(rows.filter(({ usedAt }) => usedAt === null).map(({ codeHash }) => codeHash).sort()).toEqual(
      codes.map((code) => hashRecoveryCode(code)).sort(),
    );
  });

  it('AC-7: after a regeneration the authorizing code cannot authorize another one', async () => {
    await enrol();
    const before = await seedRecoveryCodes();
    await regenerate({ password: TEST_PASSWORD, recoveryCode: before[0] }).expect(200);

    resetThrottle(app);
    const response = await regenerate({ password: TEST_PASSWORD, recoveryCode: before[0] }).expect(403);

    expect(response.body).toMatchObject({ ret: 40006, message: 'The two-factor code is incorrect' });
  });

  it('AC-8: a wrong password answers 403 and leaves the presented recovery code unused', async () => {
    await enrol();
    const before = await seedRecoveryCodes();

    const response = await regenerate({ password: 'not-the-password', recoveryCode: before[0] }).expect(403);

    expect(response.body).toMatchObject({ ret: 40003, message: 'The current password is incorrect' });
    expect((await codeRow(before[0]))?.usedAt).toBeNull();
    // Nothing was replaced either: the printed set is exactly the one seeded.
    expect(await storedHashes()).toEqual(before.map((code) => hashRecoveryCode(code)).sort());
  });

  it('AC-9: neither a TOTP nor a recovery code answers 403 with 40005', async () => {
    await enrol();

    const response = await regenerate({ password: TEST_PASSWORD }).expect(403);

    expect(response.body).toMatchObject({ ret: 40005, message: 'Enter your two-factor code' });
  });

  it('AC-10: of two requests presenting the same TOTP code the second answers 403 with 40006', async () => {
    const secret = await enrol();
    const code = authenticator.generate(secret);
    await regenerate({ password: TEST_PASSWORD, '2fa': code }).expect(200);

    resetThrottle(app);
    const response = await regenerate({ password: TEST_PASSWORD, '2fa': code }).expect(403);

    expect(response.body).toMatchObject({ ret: 40006, message: 'The two-factor code is incorrect' });
  });

  it('AC-11: a user whose 2FA is off answers 403 with 40008 (enrollment required) for any six-digit code', async () => {
    const response = await regenerate({ password: TEST_PASSWORD, '2fa': '123456' }).expect(403);

    expect(response.body).toMatchObject({ ret: 40008, message: 'Set up two-factor authentication first' });
    // No enrollment was created by the attempt, and no codes were issued.
    expect(await db.userTwoFactor.findUnique({ where: { userId } })).toBeNull();
    expect(await codeRows()).toEqual([]);
  });

  it('AC-12: a successful regeneration writes one audit entry for the account', async () => {
    const secret = await enrol();

    await regenerate({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);

    const entries = await db.auditEntry.findMany({ where: { key: 'auth.twoFactor.manage', resourceId: userId } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'auth.twoFactor.manage',
      resourceType: 'user',
      resourceId: userId,
      projectId: null,
      summary: 'recovery codes regenerated',
      actorType: 'USER',
      actorId: userId,
      origin: 'rest',
    });
  });

  it('AC-13: two concurrent consumes of the same unused code resolve true exactly once', async () => {
    const before = await seedRecoveryCodes();
    const recoveryCodes = app.get(RecoveryCodeService, { strict: false });
    const actor = { type: 'USER' as const, id: userId };

    const answers = await Promise.all([
      withTestActor(actor, () => recoveryCodes.consume({ id: userId } as IPrincipal, before[0])),
      withTestActor(actor, () => recoveryCodes.consume({ id: userId } as IPrincipal, before[0])),
    ]);

    expect(answers.filter(Boolean)).toHaveLength(1);
    expect((await codeRow(before[0]))?.usedAt).toBeInstanceOf(Date);
    // The code the race did not consume is untouched.
    expect((await codeRow(before[1]))?.usedAt).toBeNull();
  });

  it('AC-15: a missing password answers 403 auth.currentPasswordWrong without consuming the recovery code', async () => {
    await enrol();
    const before = await seedRecoveryCodes();

    const response = await regenerate({ recoveryCode: before[0] }).expect(403);

    expect(response.body).toMatchObject({ ret: 40003, message: 'The current password is incorrect' });
    expect((await codeRow(before[0]))?.usedAt).toBeNull();
  });

  it('B5: two concurrent replacements leave only the last ten codes usable', async () => {
    await enrol();
    await seedRecoveryCodes();
    const service = app.get(TwoFactorService, { strict: false });
    const actor = { type: 'USER' as const, id: userId };

    // Both calls open their own transaction; the second waits on the enabled factor's row lock, so its
    // delete runs after the first commit and takes the first set with it (branch fix B5). Without the
    // lock both delete before either inserts, and both sets stay usable.
    const [first, second] = await Promise.all([
      withTestActor(actor, () => service.regenerateRecoveryCodes(userId)),
      withTestActor(actor, () => service.regenerateRecoveryCodes(userId)),
    ]);

    const rows = await codeRows();
    const usable = rows.filter(({ usedAt }) => usedAt === null).map(({ codeHash }) => codeHash).sort();
    expect(usable).toHaveLength(10);
    // Exactly one of the two answered sets is the usable one — never a mix of the two.
    const candidates = [first.recoveryCodes.map((code) => hashRecoveryCode(code)).sort(), second.recoveryCodes.map((code) => hashRecoveryCode(code)).sort()];
    expect(candidates).toContainEqual(usable);
  });

  it('B5: a replacement whose factor is gone writes no codes', async () => {
    const service = app.get(TwoFactorService, { strict: false });

    const answer = await withTestActor({ type: 'USER' as const, id: userId },
      () => service.regenerateRecoveryCodes(userId).then(() => 'resolved', (error: unknown) => error));

    expect(answer).toMatchObject({ httpStatus: 409 });
    expect(await codeRows()).toEqual([]);
  });

  /**
   * two-factor-core-guard US-002 — the recovery store belongs to the leaf store module now, so the running
   * application must boot without `TwoFactorModule` exporting it, and the regeneration path it serves must
   * keep storing exactly the core hash of every code it printed.
   */
  it('US-002 AC-10: boots without exporting the recovery store and stores core-hashed codes', async () => {
    // The app booted in `beforeAll`; the module is the one it booted with.
    expect(Reflect.getMetadata('exports', TwoFactorModule) ?? []).not.toContain(RecoveryCodeService);
    // …and the store the module registered is reachable, so it is provided somewhere in the graph.
    expect(app.get(RecoveryCodeService, { strict: false })).toBeInstanceOf(RecoveryCodeService);

    const secret = await enrol();
    const totp = await regenerate({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);

    const codes = data<RecoveryCodesBody>(totp).recoveryCodes;
    expect(codes).toHaveLength(10);
    expect((await codeRows()).map(({ codeHash }) => codeHash).sort()).toEqual(
      codes.map((code) => coreHashRecoveryCode(code)).sort(),
    );

    resetThrottle(app);
    const before = await seedRecoveryCodes();
    const byCode = await regenerate({ password: TEST_PASSWORD, recoveryCode: before[0] }).expect(200);

    const replaced = data<RecoveryCodesBody>(byCode).recoveryCodes;
    // The authorizing code's row survives with the core hash of the code the client presented…
    expect((await codeRow(before[0]))?.codeHash).toBe(coreHashRecoveryCode(before[0]));
    expect((await codeRow(before[0]))?.usedAt).toBeInstanceOf(Date);
    // …and only the new set is usable, stored under the core hash of each returned code.
    const usable = (await codeRows()).filter(({ usedAt }) => usedAt === null).map(({ codeHash }) => codeHash).sort();
    expect(usable).toEqual(replaced.map((code) => coreHashRecoveryCode(code)).sort());
  });
});
