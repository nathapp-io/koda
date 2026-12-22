import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { generateRecoveryCodes, hashRecoveryCode } from '@nathapp/nestjs-auth-2fa';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

/**
 * account-passkeys US-003 — registration options behind availability, password and factor guards.
 * Run: cd apps/api && bun run test:scoped test/integration/auth/passkey-options.integration.spec.ts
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

interface Booted { app: NathApplication; db: PrismaClient; server: ReturnType<NathApplication['getHttpServer']> }

function suite(name: string, env: Record<string, string | undefined>, cases: (ctx: () => Fixture) => void) {
  describeDb(name, () => {
    let booted: Booted;
    let fx: Fixture;
    beforeAll(async () => {
      await resetDb();
      const app = await bootWith(env);
      booted = { app, db: fixtureDb(app), server: app.getHttpServer() };
    }, TIMEOUT);
    afterAll(async () => { await booted?.app.close(); });
    beforeEach(async () => {
      resetThrottle(booted.app);
      const email = `${randomUUID()}@example.test`;
      const user = await booted.db.user.create({
        data: { email, name: 'Passkey User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
      });
      await grantBaseline(booted.db, { type: 'USER', id: user.id });
      const login = await request(booted.server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200);
      fx = new Fixture(booted, user.id, data<{ accessToken: string }>(login).accessToken);
      resetThrottle(booted.app);
    }, TIMEOUT);
    cases(() => fx);
  });
}

class Fixture {
  constructor(private readonly b: Booted, readonly userId: string, readonly token: string) {}
  get app() { return this.b.app; }
  get db() { return this.b.db; }
  options(body: unknown, token: string = this.token) {
    return request(this.b.server).post('/api/auth/passkeys/options').set({ Authorization: `Bearer ${token}` }).send(body);
  }
  async enrol(): Promise<string> {
    const secret = authenticator.generateSecret();
    await this.db.userTwoFactor.create({
      data: { userId: this.userId, secretEncrypted: encryptToken(secret, MASTER_KEY), enabledAt: new Date() },
    });
    return secret;
  }
  async seedCodes(): Promise<string[]> {
    const codes = generateRecoveryCodes();
    await this.db.twoFactorRecoveryCode.createMany({ data: codes.map((c) => ({ userId: this.userId, codeHash: hashRecoveryCode(c) })) });
    return codes;
  }
  async codeUsedAt(code: string): Promise<Date | null | undefined> {
    return (await this.db.twoFactorRecoveryCode.findFirst({ where: { userId: this.userId, codeHash: hashRecoveryCode(code) } }))?.usedAt;
  }
  addPasskeys(n: number, prefix = 'cred') {
    return this.db.passkey.createMany({
      data: Array.from({ length: n }, (_, i) => ({ userId: this.userId, credentialId: `${prefix}-${this.userId}-${i}`, publicKey: 'pk', name: `k${i}` })),
    });
  }
}

suite('passkey registration options (PG)', { WEB_PUBLIC_URL: 'http://localhost:3000', TWO_FACTOR_ENCRYPTION_KEY: MASTER_KEY }, (f) => {
  it('AC-1: right password, no 2FA, answers 200 with challengeId and options', async () => {
    const body = data<{ challengeId: string; options: { challenge: string } }>(await f().options({ password: TEST_PASSWORD }).expect(200));
    expect(typeof body.challengeId).toBe('string');
    expect(body.options.challenge).toBeTruthy();
    const row = await f().db.passkeyChallenge.findUniqueOrThrow({ where: { id: body.challengeId } });
    expect(row).toMatchObject({ kind: 'registration', userId: f().userId });
    expect(row.sessionId).toBeTruthy();
  });

  it('AC-2: excludeCredentials names the existing passkey', async () => {
    await f().addPasskeys(1);
    const body = data<{ options: { excludeCredentials: { id: string }[] } }>(await f().options({ password: TEST_PASSWORD }).expect(200));
    expect(body.options.excludeCredentials.map((c) => c.id)).toEqual([`cred-${f().userId}-0`]);
  });

  it('AC-3: wrong password answers 403 currentPasswordWrong', async () => {
    const res = await f().options({ password: 'nope' }).expect(403);
    expect(res.body.message).toBe('The current password is incorrect');
  });

  it('AC-4: no password answers 403 currentPasswordWrong', async () => {
    const res = await f().options({}).expect(403);
    expect(res.body.message).toBe('The current password is incorrect');
  });

  it('AC-5: 2FA on, no code answers 403 with ret 40005', async () => {
    await f().enrol();
    const res = await f().options({ password: TEST_PASSWORD }).expect(403);
    expect(res.body.ret).toBe(40005);
  });

  it('AC-6: 2FA on, valid TOTP answers 200', async () => {
    const secret = await f().enrol();
    await f().options({ password: TEST_PASSWORD, '2fa': authenticator.generate(secret) }).expect(200);
  });

  it('AC-7: 2FA on, unused recovery code answers 200', async () => {
    await f().enrol();
    const codes = await f().seedCodes();
    await f().options({ password: TEST_PASSWORD, recoveryCode: codes[0] }).expect(200);
    expect(await f().codeUsedAt(codes[0])).toBeInstanceOf(Date);
  });

  it('AC-8: 2FA on, wrong password leaves the recovery code unused', async () => {
    await f().enrol();
    const codes = await f().seedCodes();
    await f().options({ password: 'nope', recoveryCode: codes[0] }).expect(403);
    expect(await f().codeUsedAt(codes[0])).toBeNull();
  });

  it('AC-10: an agent API key answers 401', async () => {
    const rawKey = `agent-${randomUUID()}`;
    const config = f().app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await f().db.agent.create({
      data: {
        name: 'Passkey agent', slug: randomUUID(), status: 'ACTIVE',
        apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex'),
      },
    });
    await grantBaseline(f().db, { type: 'AGENT', id: agent.id });
    await f().options({ password: TEST_PASSWORD }, rawKey).expect(401);
  });

  it('AC-11: an account with 20 passkeys answers 409 passkeyLimit', async () => {
    await f().addPasskeys(20);
    const res = await f().options({ password: TEST_PASSWORD }).expect(409);
    expect(res.body.message).toBe('You can have at most 20 passkeys');
  });

  it('AC-14: the sixth request within a minute answers 429', async () => {
    for (let i = 0; i < 5; i++) await f().options({ password: 'nope' }).expect(403);
    await f().options({ password: 'nope' }).expect(429);
  });
});

suite('passkey registration options without the 2FA key (PG)', { WEB_PUBLIC_URL: 'http://localhost:3000', TWO_FACTOR_ENCRYPTION_KEY: undefined }, (f) => {
  it('AC-9: 2FA on, key unset answers 503 with the core guard message', async () => {
    await f().db.userTwoFactor.create({ data: { userId: f().userId, secretEncrypted: 'x', enabledAt: new Date() } });
    const res = await f().options({ password: TEST_PASSWORD, '2fa': '123456' }).expect(503);
    expect(res.body.message).toBe('Two-factor verification is unavailable, try again later');
  });
});

suite('passkey registration options without WEB_PUBLIC_URL (PG)', { WEB_PUBLIC_URL: undefined, TWO_FACTOR_ENCRYPTION_KEY: MASTER_KEY }, (f) => {
  it('AC-12: answers 503 passkeysUnavailable', async () => {
    const res = await f().options({ password: TEST_PASSWORD }).expect(503);
    expect(res.body.message).toBe('Passkeys are not available on this server');
  });

  it('AC-13: 2FA on, right password and unused recovery code leaves the code unused', async () => {
    await f().enrol();
    const codes = await f().seedCodes();
    await f().options({ password: TEST_PASSWORD, recoveryCode: codes[0] }).expect(503);
    expect(await f().codeUsedAt(codes[0])).toBeNull();
  });
});
