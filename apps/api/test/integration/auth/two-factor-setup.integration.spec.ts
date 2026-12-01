import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { JwtStrategyProvider } from '@nathapp/nestjs-auth';
import { NathApplication } from '@nathapp/nestjs-app';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { decryptToken, encryptToken } from '../../../src/common/utils/encryption.util';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

/**
 * account-2fa US-002 — the account 2FA status and the password-confirmed setup, on real PostgreSQL.
 *
 * Every case goes through the booted API (real guards, pipes, filters and i18n). The encryption key is
 * read once at boot, so the "key unset" behavior of AC-2 and AC-8 needs its own application: the file
 * boots one app with the key set and a second one with it unset, each with its own database reset.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/two-factor-setup.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;

/** A valid 64-hex master key, the shape `env.validation.ts` accepts. */
const MASTER_KEY = '0123456789abcdef'.repeat(4);
const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';
/** The TOTP secret of a completed enrollment AC-9 writes directly, sealed with `MASTER_KEY`. */
const ENABLED_SECRET = 'JBSWY3DPEHPK3PXP';

type Pair = { accessToken: string; refreshToken: string };

/** Waits `ms`, used only by `waitForBlockedWrite`'s poll. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Boots the API with `TWO_FACTOR_ENCRYPTION_KEY` holding `key` (or with it deleted), then restores it. */
async function bootWith(encryptionKey: string | undefined): Promise<NathApplication> {
  const previous = process.env[KEY_VARIABLE];
  if (encryptionKey === undefined) delete process.env[KEY_VARIABLE];
  else process.env[KEY_VARIABLE] = encryptionKey;
  try {
    return await bootHttpApp({ registrationEnabled: false });
  } finally {
    if (previous === undefined) delete process.env[KEY_VARIABLE];
    else process.env[KEY_VARIABLE] = previous;
  }
}

describeDb('account 2FA status and setup with the encryption key set (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let pair: Pair;

  const login = async (): Promise<Pair> =>
    data<Pair>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));
  const auth = (token: string = pair.accessToken) => ({ Authorization: `Bearer ${token}` });

  const status = (token?: string) => request(server).get('/api/auth/2fa').set(auth(token));
  const setup = (body: unknown, token?: string) =>
    request(server).post('/api/auth/2fa/setup').set(auth(token)).send(body);

  type SetupBody = { secret: string; otpauthUrl: string; qrCodeDataUrl: string };
  const row = () => db.userTwoFactor.findUnique({ where: { userId } });

  /**
   * Resolves once a backend is waiting on a lock — that is, once the in-flight `setup` request has reached
   * the write the transaction above blocks (M1).
   *
   * A fixed sleep cannot answer this: if the request is slow, it may still be before its write when the
   * transaction commits, and it then reads the committed row and takes the early enabled-state check
   * instead of the write the case is about. The request is also asserted not to have answered yet, so a
   * case can never pass by racing itself.
   */
  const waitForBlockedWrite = async (response: Promise<unknown>): Promise<void> => {
    let answered = false;
    const settled = () => { answered = true; };
    response.then(settled, settled);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [waiting] = await db.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted`;
      if (waiting.waiting > 0) {
        expect(answered).toBe(false);
        return;
      }
      if (Date.now() > deadline) throw new Error('the setup request never blocked on a lock');
      await sleep(10);
    }
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootWith(MASTER_KEY);
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    // The login route and the setup route share the 5/min login limit; every case signs in again.
    resetThrottle(app);
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'Two Factor User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    userId = user.id;
    // The account keys are implicit own-data keys; the baseline binding is what a real account holds.
    await grantBaseline(db, { type: 'USER', id: userId });
    pair = await login();
  });

  it('AC-1: GET /api/auth/2fa answers enabled false, available true and no recovery codes yet', async () => {
    const response = await status().expect(200);

    // US-007 adds `required`: the instance setting, false while nobody turned enforcement on.
    expect(data(response)).toEqual({ enabled: false, available: true, required: false, recoveryCodesRemaining: 0 });
  });

  it('AC-3: POST /api/auth/2fa/setup answers a base32 secret and the Koda otpauth URI of the user', async () => {
    const body = data<SetupBody>(await setup({ password: TEST_PASSWORD }).expect(200));

    expect(body.secret).toMatch(/^[A-Z2-7]+$/);
    expect(body.otpauthUrl.startsWith(`otpauth://totp/Koda:${encodeURIComponent(email)}`)).toBe(true);
  });

  it('AC-4: the setup answer carries a PNG data URL for the QR code', async () => {
    const body = data<SetupBody>(await setup({ password: TEST_PASSWORD }).expect(200));

    expect(body.qrCodeDataUrl.startsWith('data:image/png;base64,')).toBe(true);
  });

  it('AC-5: setup stores a pending row whose sealed secret opens to the returned secret', async () => {
    const body = data<SetupBody>(await setup({ password: TEST_PASSWORD }).expect(200));

    const stored = await row();
    expect(stored?.enabledAt).toBeNull();
    expect(decryptToken(stored?.secretEncrypted ?? '', MASTER_KEY)).toBe(body.secret);
  });

  it('AC-6: a second setup answers a different secret and replaces the stored one', async () => {
    const first = data<SetupBody>(await setup({ password: TEST_PASSWORD }).expect(200));
    const second = data<SetupBody>(await setup({ password: TEST_PASSWORD }).expect(200));

    expect(second.secret).not.toBe(first.secret);
    expect(decryptToken((await row())?.secretEncrypted ?? '', MASTER_KEY)).toBe(second.secret);
  });

  it('AC-7: a wrong password answers 403 auth.currentPasswordWrong and writes no row', async () => {
    const response = await setup({ password: 'not-the-password' }).expect(403);

    expect(response.body).toMatchObject({ ret: 40003, message: 'The current password is incorrect' });
    expect(await row()).toBeNull();
  });

  it('AC-7: a missing password answers the same 403 and writes no row', async () => {
    const response = await setup({}).expect(403);

    expect(response.body).toMatchObject({ ret: 40003, message: 'The current password is incorrect' });
    expect(await row()).toBeNull();
  });

  it('AC-9: setup for a user who already has 2FA on answers 409 and keeps the stored secret', async () => {
    // A completed enrollment this request must not touch: the sealed secret is the marker read back.
    const enabled = encryptToken(ENABLED_SECRET, MASTER_KEY);
    await db.userTwoFactor.create({ data: { userId, secretEncrypted: enabled, enabledAt: new Date() } });

    const response = await setup({ password: TEST_PASSWORD }).expect(409);

    expect(response.body.message).toBe('Two-factor authentication is already on');
    expect((await row())?.secretEncrypted).toBe(enabled);
  });

  /**
   * AC-9, the concurrent shape: setup reads a *pending* row, and an enable completes the same row before
   * setup writes. The read is not the decision — the write is — so setup must refuse instead of clearing
   * `enabledAt` and replacing the secret a user's authenticator is already enrolled with.
   *
   * The interleaving is forced, not raced: a second connection holds an uncommitted `enabledAt` update (and
   * therefore the row lock) while the setup request reaches its write, then commits. Postgres re-checks the
   * write's `enabledAt IS NULL` condition against the committed row, which is what the fix relies on.
   */
  it('AC-9: setup racing a concurrent enable is refused and leaves the enabled row untouched', async () => {
    const pending = encryptToken(ENABLED_SECRET, MASTER_KEY);
    await db.userTwoFactor.create({ data: { userId, secretEncrypted: pending } });

    const enabler = createTestPrismaClient();
    let updated!: () => void;
    let release!: () => void;
    const updateDone = new Promise<void>((resolve) => { updated = resolve; });
    const holdLock = new Promise<void>((resolve) => { release = resolve; });

    const enabling = enabler.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "UserTwoFactor" SET "enabledAt" = now() WHERE "userId" = ${userId}`;
      updated();
      await holdLock;
    });

    try {
      await updateDone;
      // The request now reads the pending row (the enable is uncommitted) and blocks on its own write.
      const raced = setup({ password: TEST_PASSWORD });
      raced.catch(() => undefined);
      await waitForBlockedWrite(raced);
      release();
      await enabling;

      const response = await raced;
      expect([response.status, response.body.message]).toEqual([409, 'Two-factor authentication is already on']);
      const stored = await row();
      expect(stored?.secretEncrypted).toBe(pending);
      expect(stored?.enabledAt).not.toBeNull();
    } finally {
      release();
      await enabling?.catch(() => undefined);
      await enabler.$disconnect();
    }
  });

  /**
   * AC-5, the concurrent shape: two setups start at once and both insert. The loser's insert collides with
   * the winner's, and the recovery branch reads what actually landed: a pending row is replaced like any
   * second setup, so the request answers its own secret instead of a 500 from the primary key.
   */
  it('AC-5: a setup whose insert collides with a concurrent one replaces that pending secret', async () => {
    const enroller = createTestPrismaClient();
    let inserted!: () => void;
    let release!: () => void;
    const insertDone = new Promise<void>((resolve) => { inserted = resolve; });
    const holdLock = new Promise<void>((resolve) => { release = resolve; });

    const enrolling = enroller.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO "UserTwoFactor" ("userId", "secretEncrypted", "enabledAt", "createdAt", "updatedAt")
        VALUES (${userId}, ${'concurrent'}, NULL, now(), now())`;
      inserted();
      await holdLock;
    });

    try {
      await insertDone;
      // The request finds no row, and its insert now waits on the uncommitted one above.
      const raced = setup({ password: TEST_PASSWORD });
      raced.catch(() => undefined);
      await waitForBlockedWrite(raced);
      release();
      await enrolling;

      const response = await raced;
      const body = data<SetupBody>(response);
      expect(response.status).toBe(200);
      const stored = await row();
      expect(stored?.enabledAt).toBeNull();
      expect(decryptToken(stored?.secretEncrypted ?? '', MASTER_KEY)).toBe(body.secret);
    } finally {
      release();
      await enrolling?.catch(() => undefined);
      await enroller.$disconnect();
    }
  });

  it('AC-10: an agent API key answers 401 on both account routes', async () => {
    const rawKey = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await db.agent.create({
      data: {
        name: 'Two factor agent',
        slug: randomUUID(),
        status: 'ACTIVE',
        apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex'),
      },
    });
    await grantBaseline(db, { type: 'AGENT', id: agent.id });

    await status(rawKey).expect(401);
    await setup({ password: TEST_PASSWORD }, rawKey).expect(401);
    expect(await row()).toBeNull();
  });

  it('AC-11: a user access token signed without a sid claim answers 401 on setup', async () => {
    const legacy = app.get(JwtStrategyProvider).sign({ sub: userId, email, role: 'MEMBER', tokenVersion: 0 });

    await setup({ password: TEST_PASSWORD }, legacy).expect(401);
    expect(await row()).toBeNull();
  });
});

describeDb('account 2FA without the encryption key (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let accessToken: string;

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
    const email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'No Key User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
    const pair = data<Pair>(
      await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200),
    );
    accessToken = pair.accessToken;
  });

  it('AC-2: GET /api/auth/2fa answers available false when the app booted without the key', async () => {
    const response = await request(server).get('/api/auth/2fa').set('Authorization', `Bearer ${accessToken}`).expect(200);

    // US-007 adds `required`, which no key can change: it is the instance setting, not the server's.
    expect(data(response)).toEqual({ enabled: false, available: false, required: false, recoveryCodesRemaining: 0 });
  });

  it('AC-8: POST /api/auth/2fa/setup answers 503 twoFactorUnavailable and writes no row', async () => {
    const response = await request(server)
      .post('/api/auth/2fa/setup')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ password: TEST_PASSWORD })
      .expect(503);

    expect(response.body.message).toBe('Two-factor authentication is not available on this server');
    expect(await db.userTwoFactor.findUnique({ where: { userId } })).toBeNull();
  });
});
