import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PASSKEY_CEREMONY } from '../../../src/auth/passkeys/passkey-ceremony';
import { passkeyRelyingParty } from '../../../src/auth/passkeys/passkey-relying-party';
import { SoftwareAuthenticator } from '../../../src/auth/passkeys/test-helpers/software-authenticator';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';
import { backendPid, waitForBlockedWrite } from '../../helpers/wait-for-blocked-write';

/**
 * account-passkeys US-007 — POST /auth/login/passkey on real PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/auth/passkey-sign-in.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;
const ORIGIN = 'http://localhost:3000';
const MASTER_KEY = '0123456789abcdef'.repeat(4);
const SETTING_ID = 'default';
const RP = (() => {
  const rp = passkeyRelyingParty(ORIGIN);
  if (rp === null) throw new Error('fixture origin yields no relying party');
  return rp;
})();

async function bootWith(url: string | undefined): Promise<NathApplication> {
  const prev = { url: process.env.WEB_PUBLIC_URL, key: process.env.TWO_FACTOR_ENCRYPTION_KEY };
  if (url === undefined) delete process.env.WEB_PUBLIC_URL;
  else process.env.WEB_PUBLIC_URL = url;
  process.env.TWO_FACTOR_ENCRYPTION_KEY = MASTER_KEY;
  try {
    return await bootHttpApp({ registrationEnabled: false, ownerEmail: null });
  } finally {
    if (prev.url === undefined) delete process.env.WEB_PUBLIC_URL;
    else process.env.WEB_PUBLIC_URL = prev.url;
    if (prev.key === undefined) delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    else process.env.TWO_FACTOR_ENCRYPTION_KEY = prev.key;
  }
}

describeDb('passkey sign-in (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let server: ReturnType<NathApplication['getHttpServer']>;

  const options = async () =>
    data<{ challengeId: string; options: object }>(await request(server).post('/api/auth/login/passkey/options').expect(200));
  const signIn = (body: object) => request(server).post('/api/auth/login/passkey').send(body);
  const requireTwoFactor = (on: boolean) => db.instanceSecuritySetting.upsert({
    where: { id: SETTING_ID }, create: { id: SETTING_ID, requireTwoFactor: on }, update: { requireTwoFactor: on },
  });

  const requirePin = (on: boolean) => db.instanceSecuritySetting.update({
    where: { id: SETTING_ID }, data: { requirePasskeyVerification: on },
  });

  async function seed(counter = 0) {
    const email = `${randomUUID()}@example.test`;
    const user = await db.user.create({ data: { email, name: 'PK', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    const auth = new SoftwareAuthenticator(ORIGIN);
    const ceremony = app.get(PASSKEY_CEREMONY, { strict: false });
    const reg = await ceremony.registrationOptions(RP, { userId: user.id, userName: 'pk', excludeCredentialIds: [] });
    const verified = await ceremony.verifyRegistration(RP, { response: auth.register(reg.options, { counter }), challenge: reg.challenge });
    if (verified === null) throw new Error('fixture registration failed');
    const passkey = await db.passkey.create({
      data: {
        userId: user.id, credentialId: verified.credentialId, publicKey: verified.publicKey, counter: BigInt(counter),
        transports: verified.transports, aaguid: verified.aaguid, name: 'k',
      },
    });
    return { user, email, auth, passkey };
  }
  /** A ready-to-send body for a fresh challenge. */
  async function answer(auth: SoftwareAuthenticator, counter = 1) {
    const c = await options();
    return { challengeId: c.challengeId, credential: auth.signIn(c.options, { counter }) };
  }

  beforeAll(async () => {
    await resetDb();
    app = await bootWith(ORIGIN);
    db = fixtureDb(app);
    server = app.getHttpServer();
  }, TIMEOUT);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    resetThrottle(app);
    await requireTwoFactor(false);
    await requirePin(true);
  });

  it('text PostgreSQL cannot store is refused like any other bad answer, not with a 500', async () => {
    const { auth } = await seed();
    const good = await answer(auth);
    const nul = String.fromCharCode(0);
    await signIn({ ...good, challengeId: `x${nul}` }).expect(401);
    await signIn({ ...good, credential: { ...good.credential, id: `x${nul}` } }).expect(401);
  });

  it('PIN rule on: an answer without user verification is refused', async () => {
    const { auth } = await seed();
    const c = await options();
    expect(c.options).toMatchObject({ userVerification: 'required' });
    await signIn({ challengeId: c.challengeId, credential: auth.signIn(c.options, { userVerified: false }) }).expect(401);
  });

  it('PIN rule off: an answer without user verification signs in, with 2FA required for all too', async () => {
    await requireTwoFactor(true);
    await requirePin(false);
    const { auth } = await seed();
    const c = await options();
    expect(c.options).toMatchObject({ userVerification: 'preferred' });
    const res = await signIn({ challengeId: c.challengeId, credential: auth.signIn(c.options, { userVerified: false }) }).expect(200);
    expect(data<{ accessToken: string }>(res).accessToken).toEqual(expect.any(String));
  });

  it('PIN rule turned on after the prompt opened: the answer without user verification is refused', async () => {
    await requirePin(false);
    const { auth } = await seed();
    const c = await options();
    await requirePin(true);
    await signIn({ challengeId: c.challengeId, credential: auth.signIn(c.options, { userVerified: false }) }).expect(401);
  });

  it('AC-1: options, login and then GET /auth/me for the owner', async () => {
    const { user, auth } = await seed();
    const res = await signIn(await answer(auth)).expect(200);
    const { accessToken } = data<{ accessToken: string }>(res);
    const me = await request(server).get('/api/auth/me').set({ Authorization: `Bearer ${accessToken}` }).expect(200);
    expect(data<{ id: string }>(me).id).toBe(user.id);
  });

  it('AC-2: with 2FA required for all, an account without 2FA gets an accessToken', async () => {
    await requireTwoFactor(true);
    const { auth } = await seed();
    const res = await signIn(await answer(auth)).expect(200);
    expect(data<{ accessToken: string }>(res).accessToken).toEqual(expect.any(String));
  });

  it('AC-3: an account with 2FA on gets an accessToken', async () => {
    await requireTwoFactor(true);
    const { user, auth } = await seed();
    await db.userTwoFactor.create({ data: { userId: user.id, secretEncrypted: 'sealed', enabledAt: new Date() } });
    const res = await signIn(await answer(auth)).expect(200);
    expect(data<{ accessToken: string }>(res).accessToken).toEqual(expect.any(String));
  });

  it('AC-4: password login of a passkey account without 2FA still answers enrollmentRequired', async () => {
    await requireTwoFactor(true);
    const { email } = await seed();
    const res = await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200);
    expect(data<{ enrollmentRequired: boolean }>(res).enrollmentRequired).toBe(true);
  });

  it('AC-5: a disabled account answers the same 401 body as an unknown credential', async () => {
    const { user, auth } = await seed();
    await db.user.update({ where: { id: user.id }, data: { disabled: true } });
    const disabled = await signIn(await answer(auth)).expect(401);
    const stranger = await signIn(await answer(new SoftwareAuthenticator(ORIGIN))).expect(401);
    expect(disabled.body).toEqual(stranger.body);
    expect(await db.authSession.count({ where: { userId: user.id } })).toBe(0);
  });

  it('AC-6: counter 7 is stored', async () => {
    const { auth, passkey } = await seed();
    await signIn(await answer(auth, 7)).expect(200);
    expect((await db.passkey.findUniqueOrThrow({ where: { id: passkey.id } })).counter).toBe(7n);
  });

  it('AC-7: GET /auth/passkeys shows lastUsedAt', async () => {
    const { auth, passkey } = await seed();
    const res = await signIn(await answer(auth)).expect(200);
    const { accessToken } = data<{ accessToken: string }>(res);
    const list = await request(server).get('/api/auth/passkeys').set({ Authorization: `Bearer ${accessToken}` }).expect(200);
    const row = data<{ id: string; lastUsedAt: string | null }[]>(list).find((p) => p.id === passkey.id);
    expect(row?.lastUsedAt).toEqual(expect.any(String));
  });

  it('AC-8: two concurrent answers with the same counter succeed exactly once', async () => {
    const { auth } = await seed();
    const [a, b] = [await answer(auth, 3), await answer(auth, 3)];
    const results = await Promise.all([signIn(a), signIn(b)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  /** Holds the owner's row lock, sends a sign-in that blocks on it, applies `change`, commits. */
  async function blockedSignIn(userId: string, body: object, change: (tx: PrismaClient) => Promise<unknown>) {
    let pending: Promise<request.Response> | undefined;
    await db.$transaction(async (tx) => {
      const client = tx as unknown as PrismaClient;
      await client.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      pending = (async () => await signIn(body))();
      await waitForBlockedWrite(client, await backendPid(client), pending, 'the sign-in');
      await change(client);
    }, { timeout: 60_000, maxWait: 60_000 });
    return pending as Promise<request.Response>;
  }

  it('AC-9: a passkey removed while the request waits for the user lock answers 401, no session', async () => {
    const { user, auth, passkey } = await seed();
    const res = await blockedSignIn(user.id, await answer(auth), (tx) => tx.passkey.delete({ where: { id: passkey.id } }));
    expect(res.status).toBe(401);
    expect(await db.authSession.count({ where: { userId: user.id } })).toBe(0);
  });

  it('AC-10: an account disabled while the request waits for the user lock answers 401, no session', async () => {
    const { user, auth } = await seed();
    const res = await blockedSignIn(user.id, await answer(auth), (tx) => tx.user.update({ where: { id: user.id }, data: { disabled: true } }));
    expect(res.status).toBe(401);
    expect(await db.authSession.count({ where: { userId: user.id } })).toBe(0);
  });

  it('AC-11: one audit entry session.login for the owner as USER', async () => {
    const { user, auth } = await seed();
    await signIn(await answer(auth)).expect(200);
    const entries = await db.auditEntry.findMany({ where: { key: 'session.login', resourceId: user.id } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actorType: 'USER', actorId: user.id, resourceType: 'user', summary: 'signed in with a passkey', origin: 'rest',
    });
  });

  it('AC-13: the sixth request within a minute answers 429', async () => {
    for (let i = 0; i < 5; i++) await signIn({ challengeId: 'nope', credential: {} }).expect(401);
    await signIn({ challengeId: 'nope', credential: {} }).expect(429);
  });
});

describeDb('passkey sign-in without WEB_PUBLIC_URL (PG)', () => {
  let app: NathApplication;
  beforeAll(async () => { await resetDb(); app = await bootWith(undefined); }, TIMEOUT);
  afterAll(async () => { await app?.close(); });

  it('AC-12: answers 503 with the passkeysUnavailable message', async () => {
    const res = await request(app.getHttpServer()).post('/api/auth/login/passkey').send({ challengeId: 'x', credential: {} }).expect(503);
    expect(res.body.message).toBe('Passkeys are not available on this server');
  });
});
