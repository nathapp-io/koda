import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { SoftwareAuthenticator, type AnswerOptions } from '../../../src/auth/passkeys/test-helpers/software-authenticator';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { MembershipService } from '../../../src/permissions/membership.service';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

/**
 * `@RequiresIdentityProof()` over the booted API, on the first route that uses it: turning the passkey PIN
 * rule off needs a passkey with its PIN, a two-factor or recovery code, or the password. Turning it on needs none.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/auth/identity-proof.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const ORIGIN = 'http://localhost:3000';
const RULE = '/api/admin/security/passkeys';
const ENV = { WEB_PUBLIC_URL: ORIGIN, TWO_FACTOR_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4) };
interface Account { id: string; token: string }

describeDb('proof of identity for turning the passkey PIN rule off (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let admin: Account;

  const auth = (account: Account) => ({ Authorization: `Bearer ${account.token}` });
  const post = (path: string, account: Account, body: object = {}) => {
    resetThrottle(app);
    return request(server).post(path).set(auth(account)).send(body);
  };
  const patch = (body: object, account = admin) => request(server).patch(RULE).set(auth(account)).send(body);
  const turnOff = (proof: object = {}, account = admin) => patch({ requirePasskeyVerification: false, ...proof }, account);
  const stored = async () => (await db.instanceSecuritySetting.findUnique({ where: { id: 'default' } }))?.requirePasskeyVerification;

  async function login(email: string): Promise<string> {
    resetThrottle(app);
    return data<{ accessToken: string }>(
      await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200),
    ).accessToken;
  }
  async function createAdmin(): Promise<Account & { email: string }> {
    const email = `${randomUUID()}@example.test`;
    const user = await db.user.create({ data: { email, name: 'Rule admin', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    await grantRole(db, { type: 'USER', id: user.id }, 'admin', null);
    await app.get(MembershipService).invalidatePermissions();
    return { id: user.id, email, token: await login(email) };
  }
  async function addPasskey(account: Account): Promise<SoftwareAuthenticator> {
    const key = new SoftwareAuthenticator(ORIGIN);
    const started = data<{ challengeId: string; options: object }>(
      await post('/api/auth/passkeys/options', account, { password: TEST_PASSWORD }).expect(200),
    );
    await post('/api/auth/passkeys', account, {
      challengeId: started.challengeId, name: 'k', credential: key.register(started.options),
    }).expect(201);
    return key;
  }
  async function passkeyProof(key: SoftwareAuthenticator, account = admin, answer: AnswerOptions = {}) {
    const started = data<{ challengeId: string; options: object }>(await post('/api/auth/passkeys/step-up/options', account).expect(200));
    return { passkey: { challengeId: started.challengeId, credential: key.signIn(started.options, answer) } };
  }
  async function enableTwoFactor(account: Account): Promise<{ secret: string; recoveryCodes: string[] }> {
    const { secret } = data<{ secret: string }>(await post('/api/auth/2fa/setup', account, { password: TEST_PASSWORD }).expect(200));
    // The previous time step is inside the accepted window, so the current one stays unused for the proof.
    const previous = authenticator.clone({ epoch: Date.now() - 30_000 }).generate(secret);
    const { recoveryCodes } = data<{ recoveryCodes: string[] }>(await post('/api/auth/2fa/enable', account, { '2fa': previous }).expect(200));
    return { secret, recoveryCodes };
  }

  beforeAll(async () => {
    await resetDb();
    const previous = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
    Object.assign(process.env, ENV);
    try {
      app = await bootHttpApp({ registrationEnabled: false, ownerEmail: null });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    await db.instanceSecuritySetting.deleteMany();
    await db.approvalPolicy.deleteMany();
    admin = await createAdmin();
    resetThrottle(app);
  });

  it('refuses without a proof, and turning on needs none', async () => {
    const refused = await turnOff().expect(403);
    expect(refused.body.message).toBe('Confirm it is you with a passkey, a two-factor code or your password');
    expect(await stored()).toBeUndefined();
    await patch({ requirePasskeyVerification: true }).expect(200);
    expect(await stored()).toBe(true);
  });

  it.each(['false', 0, null])('refuses %j as a value instead of reading it as off', async (value) => {
    await patch({ requirePasskeyVerification: value } as object).expect(400);
    expect(await stored()).toBeUndefined();
  });

  it('accepts the password and refuses a wrong one', async () => {
    await turnOff({ password: 'wrong' }).expect(403);
    expect(await stored()).toBeUndefined();
    await turnOff({ password: TEST_PASSWORD }).expect(200);
    expect(await stored()).toBe(false);
  });

  it('accepts a two-factor code and a recovery code, once each', async () => {
    const { secret, recoveryCodes } = await enableTwoFactor(admin);
    const code = authenticator.generate(secret);
    await turnOff({ '2fa': code }).expect(200);
    await turnOff({ '2fa': code }).expect(403);
    await turnOff({ recoveryCode: recoveryCodes[0] }).expect(200);
    await turnOff({ recoveryCode: recoveryCodes[0] }).expect(403);
  });

  it('refuses any code on an account without two-factor authentication', async () => {
    await turnOff({ '2fa': '123456' }).expect(403);
    await turnOff({ recoveryCode: 'ABCDE-FGHIJ' }).expect(403);
    expect(await stored()).toBeUndefined();
  });

  it('accepts a passkey once, and records its use', async () => {
    const key = await addPasskey(admin);
    const proof = await passkeyProof(key);
    await turnOff(proof).expect(200);
    expect(await stored()).toBe(false);
    expect((await db.passkey.findFirst({ where: { userId: admin.id } }))?.lastUsedAt).not.toBeNull();
    await turnOff(proof).expect(403);
  });

  it('refuses a passkey answer without a PIN, also while the rule is already off', async () => {
    const key = await addPasskey(admin);
    await turnOff(await passkeyProof(key, admin, { userVerified: false })).expect(403);
    expect(await stored()).toBeUndefined();
    await turnOff({ password: TEST_PASSWORD }).expect(200);
    await turnOff(await passkeyProof(key, admin, { userVerified: false })).expect(403);
  });

  it('refuses a passkey of another account, and a challenge of another account or session', async () => {
    const own = await addPasskey(admin);
    const other = await createAdmin();
    const theirs = await addPasskey(other);
    await turnOff(await passkeyProof(theirs, admin)).expect(403);
    await turnOff(await passkeyProof(own, other), admin).expect(403);
    const email = (await db.user.findUniqueOrThrow({ where: { id: admin.id } })).email;
    const secondSession = { id: admin.id, token: await login(email) };
    await turnOff(await passkeyProof(own, secondSession), admin).expect(403);
    expect(await stored()).toBeUndefined();
  });

  it('refuses a sign-in challenge as the proof', async () => {
    const key = await addPasskey(admin);
    const c = data<{ challengeId: string; options: object }>(await request(server).post('/api/auth/login/passkey/options').expect(200));
    await turnOff({ passkey: { challengeId: c.challengeId, credential: key.signIn(c.options) } }).expect(403);
  });

  it('refuses a step-up challenge for signing in', async () => {
    const key = await addPasskey(admin);
    const { passkey } = await passkeyProof(key);
    await request(server).post('/api/auth/login/passkey').send(passkey).expect(401);
  });

  it('names only the own passkeys in the options, and answers 404 with none', async () => {
    await post('/api/auth/passkeys/step-up/options', admin).expect(404);
    const key = await addPasskey(admin);
    const { options } = data<{ options: { userVerification: string; allowCredentials: { id: string }[] } }>(
      await post('/api/auth/passkeys/step-up/options', admin).expect(200),
    );
    expect(options.userVerification).toBe('required');
    expect(options.allowCredentials.map((c) => c.id)).toEqual([key.credentialId]);
  });

  it('judges only the first proof: a wrong passkey is not rescued by the right password', async () => {
    await turnOff({ passkey: { challengeId: 'nope', credential: {} }, password: TEST_PASSWORD }).expect(403);
    expect(await stored()).toBeUndefined();
  });

  it('refuses a list as the body', async () => {
    await request(server).patch(RULE).set(auth(admin)).send([{ requirePasskeyVerification: false }]).expect(400);
    expect(await stored()).toBeUndefined();
  });

  it('checks the permission first: a person without it spends no recovery code', async () => {
    const { recoveryCodes } = await enableTwoFactor(admin);
    await db.roleBinding.deleteMany({ where: { principalId: admin.id, role: { key: 'admin' } } });
    await app.get(MembershipService).invalidatePermissions();
    await turnOff({ recoveryCode: recoveryCodes[0] }).expect(403);
    expect(await db.twoFactorRecoveryCode.count({ where: { userId: admin.id, usedAt: { not: null } } })).toBe(0);
  });

  it('limits attempts like sign-in', async () => {
    for (let i = 0; i < 5; i++) await turnOff({ password: 'wrong' }).expect(403);
    await turnOff({ password: TEST_PASSWORD }).expect(429);
    expect(await stored()).toBeUndefined();
  });

  it('an agent can never turn it off, and waits for approval to turn it on without any proof being stored', async () => {
    const rawKey = `agent-${randomUUID()}`;
    const { apiKeySecret } = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await db.agent.create({
      data: { name: 'Rule agent', slug: randomUUID(), status: 'ACTIVE', apiKeyHash: createHmac('sha256', apiKeySecret).update(rawKey).digest('hex') },
    });
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['instance.security.update'], null);
    await app.get(PermissionCache).invalidate();
    const asAgent = { id: agent.id, token: rawKey };
    await turnOff({ password: TEST_PASSWORD }, asAgent).expect(401);

    await seedWaitPolicy(db, 'instance.security.update', null);
    const pending = await patch({ requirePasskeyVerification: true, password: 'do-not-store' }, asAgent).expect(202);
    const row = await db.approvalRequest.findUniqueOrThrow({ where: { id: data<{ id: string }>(pending).id } });
    expect(JSON.stringify(row)).not.toContain('do-not-store');
    expect(await stored()).toBeUndefined();
    await post(`/api/approvals/${row.id}/decisions`, admin, { decision: 'approve' }).expect(200);
    expect(await stored()).toBe(true);
  });
});
