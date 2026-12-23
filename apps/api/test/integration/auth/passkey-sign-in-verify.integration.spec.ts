import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Logger } from '@nestjs/common';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PasskeySignInService } from '../../../src/auth/passkeys/passkey-sign-in.service';
import { passkeyRelyingParty } from '../../../src/auth/passkeys/passkey-relying-party';
import { SoftwareAuthenticator } from '../../../src/auth/passkeys/test-helpers/software-authenticator';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

/**
 * account-passkeys US-006 — sign-in options and PasskeySignInService.verify.
 * Run: cd apps/api && bun run test:scoped test/integration/auth/passkey-sign-in-verify.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;
const ORIGIN = 'http://localhost:3000';
const RP = (() => {
  const rp = passkeyRelyingParty(ORIGIN);
  if (rp === null) throw new Error('fixture origin yields no relying party');
  return rp;
})();
// The service throws the i18n key; the HTTP filter translates it to 'That passkey did not work'.
const INVALID = 'auth.passkeyInvalid.40000';

async function bootWith(url: string | undefined): Promise<NathApplication> {
  const previous = process.env.WEB_PUBLIC_URL;
  if (url === undefined) delete process.env.WEB_PUBLIC_URL;
  else process.env.WEB_PUBLIC_URL = url;
  try {
    return await bootHttpApp({ registrationEnabled: false });
  } finally {
    if (previous === undefined) delete process.env.WEB_PUBLIC_URL;
    else process.env.WEB_PUBLIC_URL = previous;
  }
}

describeDb('passkey sign-in options and verify (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let service: PasskeySignInService;
  const optionsReq = () => request(app.getHttpServer()).post('/api/auth/login/passkey/options');

  beforeAll(async () => {
    await resetDb();
    app = await bootWith(ORIGIN);
    db = fixtureDb(app);
    service = app.get(PasskeySignInService, { strict: false });
  }, TIMEOUT);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });
  afterEach(() => { vi.restoreAllMocks(); });

  // The route runs inside the request's action context; a direct call needs one too.
  const verify = (...args: Parameters<PasskeySignInService['verify']>) =>
    withTestActor({ type: 'USER', id: 'passkey-sign-in-test' }, () => service.verify(...args));

  async function seed(counter = 0) {
    const user = await db.user.create({ data: { email: `${randomUUID()}@example.test`, name: 'PK', passwordHash: 'x' } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    const auth = new SoftwareAuthenticator(ORIGIN);
    const stored = await registerStored(user.id, auth, counter);
    return { user, auth, stored };
  }

  async function registerStored(userId: string, auth: SoftwareAuthenticator, counter: number) {
    // Register through the real ceremony so the stored public key matches the authenticator.
    const { PASSKEY_CEREMONY } = await import('../../../src/auth/passkeys/passkey-ceremony');
    const ceremony = app.get(PASSKEY_CEREMONY, { strict: false });
    const { options, challenge } = await ceremony.registrationOptions(RP, { userId, userName: 'pk', excludeCredentialIds: [] });
    const verified = await ceremony.verifyRegistration(RP, { response: auth.register(options, { counter }), challenge });
    if (verified === null) throw new Error('fixture registration failed');
    return db.passkey.create({
      data: {
        userId, credentialId: verified.credentialId, publicKey: verified.publicKey, counter: BigInt(counter),
        transports: verified.transports, aaguid: verified.aaguid, name: 'k',
      },
    });
  }

  async function challenge() {
    const body = data<{ challengeId: string; options: object }>(await optionsReq().expect(200));
    return body;
  }

  it('AC-1: options without credentials answers 200 with challengeId and options', async () => {
    const body = data<{ challengeId: string; options: { challenge: string } }>(await optionsReq().expect(200));
    expect(typeof body.challengeId).toBe('string');
    expect(body.options.challenge).toBeTruthy();
  });

  it('AC-2: options name no credential even when a passkey is stored', async () => {
    await seed();
    const body = data<{ options: { allowCredentials?: unknown[] } }>(await optionsReq().expect(200));
    expect(body.options.allowCredentials ?? []).toEqual([]);
  });

  it('AC-4: thirty options requests answer 200, the next 429', async () => {
    for (let i = 0; i < 30; i++) await optionsReq().expect(200);
    await optionsReq().expect(429);
  });

  it('AC-5: a valid answer resolves with the passkey and the answer counter', async () => {
    const { auth, stored } = await seed();
    const c = await challenge();
    const out = await verify(RP, { challengeId: c.challengeId, credential: auth.signIn(c.options, { counter: 1 }) }, new Date());
    expect(out.passkey.id).toBe(stored.id);
    expect(out.newCounter).toBe(1);
  });

  it('AC-6: an unknown challenge id is refused', async () => {
    const { auth } = await seed();
    const c = await challenge();
    await expect(verify(RP, { challengeId: 'nope', credential: auth.signIn(c.options) }, new Date()))
      .rejects.toMatchObject({ message: INVALID });
  });

  it('AC-7: a second answer for a succeeded challenge is refused', async () => {
    const { auth } = await seed();
    const c = await challenge();
    const input = { challengeId: c.challengeId, credential: auth.signIn(c.options) };
    await verify(RP, input, new Date());
    await expect(verify(RP, input, new Date())).rejects.toMatchObject({ message: INVALID });
  });

  it('AC-8: after a wrong-origin refusal the valid answer is refused too', async () => {
    const { auth } = await seed();
    const c = await challenge();
    await expect(verify(RP, { challengeId: c.challengeId, credential: auth.signIn(c.options, { origin: 'http://evil.test' }) }, new Date()))
      .rejects.toMatchObject({ message: INVALID });
    await expect(verify(RP, { challengeId: c.challengeId, credential: auth.signIn(c.options) }, new Date()))
      .rejects.toMatchObject({ message: INVALID });
  });

  it('AC-9: of two concurrent calls with one valid answer exactly one resolves', async () => {
    const { auth } = await seed();
    const c = await challenge();
    const input = { challengeId: c.challengeId, credential: auth.signIn(c.options) };
    const results = await Promise.allSettled([verify(RP, input, new Date()), verify(RP, input, new Date())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('AC-10: a credential id that is not stored is refused', async () => {
    const stranger = new SoftwareAuthenticator(ORIGIN);
    const c = await challenge();
    await expect(verify(RP, { challengeId: c.challengeId, credential: stranger.signIn(c.options) }, new Date()))
      .rejects.toMatchObject({ message: INVALID });
  });

  it('AC-11: a user handle naming another user is refused', async () => {
    const { auth } = await seed();
    const c = await challenge();
    const handle = Buffer.from('someone-else').toString('base64url');
    await expect(verify(RP, { challengeId: c.challengeId, credential: auth.signIn(c.options, { userHandle: handle }) }, new Date()))
      .rejects.toMatchObject({ message: INVALID });
  });

  it('AC-12: a valid answer without a user handle resolves', async () => {
    const { auth } = await seed();
    const c = await challenge();
    await expect(verify(RP, { challengeId: c.challengeId, credential: auth.signIn(c.options, { userHandle: null }) }, new Date()))
      .resolves.toMatchObject({ newCounter: 1 });
  });

  it('AC-13: stored counter 5 and answer counter 5 is refused', async () => {
    const { auth } = await seed(5);
    const c = await challenge();
    await expect(verify(RP, { challengeId: c.challengeId, credential: auth.signIn(c.options, { counter: 5 }) }, new Date()))
      .rejects.toMatchObject({ message: INVALID });
  });

  it('AC-14: the counter refusal logs one warning with the passkey id and not the credential id', async () => {
    const { auth, stored } = await seed(5);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const c = await challenge();
    await expect(verify(RP, { challengeId: c.challengeId, credential: auth.signIn(c.options, { counter: 5 }) }, new Date()))
      .rejects.toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain(stored.id);
    expect(line).not.toContain(stored.credentialId);
  });

  it('AC-15: stored counter 0 and answer counter 0 resolves', async () => {
    const { auth } = await seed(0);
    const c = await challenge();
    await expect(verify(RP, { challengeId: c.challengeId, credential: auth.signIn(c.options, { counter: 0 }) }, new Date()))
      .resolves.toMatchObject({ newCounter: 0 });
  });
});

describeDb('passkey sign-in options without WEB_PUBLIC_URL (PG)', () => {
  let app: NathApplication;
  beforeAll(async () => { app = await bootWith(undefined); }, TIMEOUT);
  afterAll(async () => { await app?.close(); });

  it('AC-3: answers 503 passkeysUnavailable', async () => {
    const res = await request(app.getHttpServer()).post('/api/auth/login/passkey/options').expect(503);
    expect(res.body.message).toBe('Passkeys are not available on this server');
  });
});
