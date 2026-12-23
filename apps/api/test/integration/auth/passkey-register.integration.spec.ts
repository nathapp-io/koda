import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { SoftwareAuthenticator } from '../../../src/auth/passkeys/test-helpers/software-authenticator';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';
import { backendPid, waitForBlockedWrite } from '../../helpers/wait-for-blocked-write';

/**
 * account-passkeys US-004 — storing and listing passkeys, on real PostgreSQL, with the real software authenticator.
 * Run: cd apps/api && bun run test:scoped test/integration/auth/passkey-register.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;
const ORIGIN = 'http://localhost:3000';

async function bootWith(webPublicUrl: string | undefined): Promise<NathApplication> {
  const previous = process.env.WEB_PUBLIC_URL;
  if (webPublicUrl === undefined) delete process.env.WEB_PUBLIC_URL;
  else process.env.WEB_PUBLIC_URL = webPublicUrl;
  try {
    return await bootHttpApp({ registrationEnabled: false });
  } finally {
    if (previous === undefined) delete process.env.WEB_PUBLIC_URL;
    else process.env.WEB_PUBLIC_URL = previous;
  }
}

interface Booted { app: NathApplication; db: PrismaClient; server: ReturnType<NathApplication['getHttpServer']> }
interface Issued { challengeId: string; options: { challenge: string } }

class Account {
  constructor(private readonly b: Booted, readonly userId: string, readonly email: string, readonly token: string) {}
  get db() { return this.b.db; }
  get server() { return this.b.server; }

  async login(): Promise<string> {
    resetThrottle(this.b.app);
    const res = await request(this.b.server).post('/api/auth/login').send({ email: this.email, password: TEST_PASSWORD }).expect(200);
    return data<{ accessToken: string }>(res).accessToken;
  }
  async issue(token: string = this.token): Promise<Issued> {
    resetThrottle(this.b.app);
    return data<Issued>(await request(this.b.server).post('/api/auth/passkeys/options')
      .set({ Authorization: `Bearer ${token}` }).send({ password: TEST_PASSWORD }).expect(200));
  }
  store(body: unknown, token: string = this.token) {
    return request(this.b.server).post('/api/auth/passkeys').set({ Authorization: `Bearer ${token}` }).send(body);
  }
  list(token: string = this.token) {
    return request(this.b.server).get('/api/auth/passkeys').set({ Authorization: `Bearer ${token}` });
  }
  /** Options plus the answer of a fresh software authenticator. */
  async ready(name = 'Laptop', token: string = this.token) {
    const issued = await this.issue(token);
    const authenticator = new SoftwareAuthenticator(ORIGIN);
    return { authenticator, issued, body: { challengeId: issued.challengeId, name, credential: authenticator.register(issued.options) } };
  }
  addPasskeys(n: number) {
    return this.db.passkey.createMany({
      data: Array.from({ length: n }, (_, i) => ({ userId: this.userId, credentialId: `seed-${this.userId}-${i}`, publicKey: 'pk', name: `k${i}` })),
    });
  }
  /**
   * Holds the user row lock (the one `changePassword` takes) while `whileHeld` runs. `whileHeld` may write
   * through `tx`; the transaction commits when it returns.
   */
  holdUserLock(whileHeld: (tx: PrismaClient, pid: number) => Promise<void>): Promise<void> {
    return this.db.$transaction(async (tx) => {
      const client = tx as unknown as PrismaClient;
      await client.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${this.userId} FOR UPDATE`;
      await whileHeld(client, await backendPid(client));
    }, { timeout: 60_000, maxWait: 60_000 });
  }
}

function suite(name: string, webPublicUrl: string | undefined, cases: (ctx: () => Account) => void) {
  describeDb(name, () => {
    let booted: Booted;
    let account: Account;
    beforeAll(async () => {
      await resetDb();
      const app = await bootWith(webPublicUrl);
      booted = { app, db: fixtureDb(app), server: app.getHttpServer() };
    }, TIMEOUT);
    afterAll(async () => { await booted?.app.close(); });
    beforeEach(async () => {
      const email = `${randomUUID()}@example.test`;
      const user = await booted.db.user.create({ data: { email, name: 'Passkey User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
      await grantBaseline(booted.db, { type: 'USER', id: user.id });
      resetThrottle(booted.app);
      const login = await request(booted.server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200);
      account = new Account(booted, user.id, email, data<{ accessToken: string }>(login).accessToken);
    }, TIMEOUT);
    cases(() => account);
  });
}

type Answer = Awaited<ReturnType<Account['store']>>;

suite('passkey registration store and list (PG)', ORIGIN, (a) => {
  it('AC-1: options then store with the software authenticator answers 201 with a PasskeyDto, never used', async () => {
    const { authenticator, body } = await a().ready('Laptop');
    const res = await a().store(body).expect(201);
    expect(data<Record<string, unknown>>(res)).toMatchObject({ name: 'Laptop', lastUsedAt: null });
    const row = await a().db.passkey.findFirstOrThrow({ where: { userId: a().userId } });
    expect(row.credentialId).toBe(authenticator.credentialId);
    expect(data<{ id: string }>(res).id).toBe(row.id);
  });

  it('AC-2: the list answers exactly the caller\'s passkeys, oldest first', async () => {
    const other = await a().db.user.create({ data: { email: `${randomUUID()}@example.test`, name: 'Other', passwordHash: 'x' } });
    await grantBaseline(a().db, { type: 'USER', id: other.id });
    await a().db.passkey.create({ data: { userId: other.id, credentialId: `o-${randomUUID()}`, publicKey: 'pk', name: 'theirs' } });
    await a().db.passkey.create({ data: { userId: a().userId, credentialId: `b-${randomUUID()}`, publicKey: 'pk', name: 'second', createdAt: new Date('2027-02-01') } });
    await a().db.passkey.create({ data: { userId: a().userId, credentialId: `a-${randomUUID()}`, publicKey: 'pk', name: 'first', createdAt: new Date('2027-01-01') } });
    const res = await a().list().expect(200);
    expect(data<{ name: string }[]>(res).map((p) => p.name)).toEqual(['first', 'second']);
  });

  it('AC-3: each row has exactly id, name, createdAt and lastUsedAt', async () => {
    await a().addPasskeys(1);
    const rows = data<Record<string, unknown>[]>(await a().list().expect(200));
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual(['createdAt', 'id', 'lastUsedAt', 'name']);
  });

  it('AC-4: a challenge issued to another session of the same user answers 401 passkeyChallengeInvalid', async () => {
    const otherToken = await a().login();
    const { body } = await a().ready('Laptop', otherToken);
    const res = await a().store(body).expect(401);
    expect(res.body.message).toBe('This request has expired; start again');
    expect(await a().db.passkey.count({ where: { userId: a().userId } })).toBe(0);
  });

  it('AC-5: an answer made at another origin answers 400 passkeyNotVerified', async () => {
    const issued = await a().issue();
    const credential = new SoftwareAuthenticator(ORIGIN).register(issued.options, { origin: 'https://evil.example.test' });
    const res = await a().store({ challengeId: issued.challengeId, name: 'x', credential }).expect(400);
    expect(res.body.message).toBe('The passkey could not be verified');
    expect(await a().db.passkey.count({ where: { userId: a().userId } })).toBe(0);
  });

  it('AC-6: after a refused answer, a valid answer for the same challenge answers 401', async () => {
    const issued = await a().issue();
    const authenticator = new SoftwareAuthenticator(ORIGIN);
    await a().store({ challengeId: issued.challengeId, name: 'x', credential: authenticator.register(issued.options, { origin: 'https://evil.example.test' }) }).expect(400);
    const res = await a().store({ challengeId: issued.challengeId, name: 'x', credential: authenticator.register(issued.options) }).expect(401);
    expect(res.body.message).toBe('This request has expired; start again');
  });

  it('AC-7: a credential id that is already stored answers 409 passkeyAlreadyRegistered', async () => {
    const { authenticator, body } = await a().ready();
    await a().db.passkey.create({ data: { userId: a().userId, credentialId: authenticator.credentialId, publicKey: 'pk', name: 'dup' } });
    const res = await a().store(body).expect(409);
    expect(res.body.message).toBe('This passkey is already registered');
    expect(await a().db.passkey.count({ where: { userId: a().userId } })).toBe(1);
  });

  it('AC-8: two concurrent valid stores for an account with 19 passkeys leave exactly 20', async () => {
    await a().addPasskeys(19);
    const first = await a().ready('one');
    const second = await a().ready('two');
    const answers: { pending?: Promise<Answer[]> } = {};
    await a().holdUserLock(async (tx, pid) => {
      const p1 = (async () => await a().store(first.body))();
      const p2 = (async () => await a().store(second.body))();
      await waitForBlockedWrite(tx, pid, p1, 'the first store');
      await waitForBlockedWrite(tx, pid, p2, 'the second store');
      answers.pending = Promise.all([p1, p2]);
    });
    const statuses = (await (answers.pending ?? Promise.reject(new Error('stores never started')))).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409]);
    expect(await a().db.passkey.count({ where: { userId: a().userId } })).toBe(20);
  });

  it('AC-9: an account disabled while the store waits for the user row lock gets no passkey', async () => {
    const { body } = await a().ready();
    const held: { pending?: Promise<Answer> } = {};
    await a().holdUserLock(async (tx, pid) => {
      const pending = (async () => await a().store(body))();
      held.pending = pending;
      await waitForBlockedWrite(tx, pid, pending, 'the store');
      await tx.user.update({ where: { id: a().userId }, data: { disabled: true } });
    });
    expect((await (held.pending ?? Promise.reject(new Error('store never started')))).status).toBe(401);
    expect(await a().db.passkey.count({ where: { userId: a().userId } })).toBe(0);
  });

  it('AC-10: a session revoked while the store waits for the user row lock gets no passkey', async () => {
    const { body } = await a().ready();
    const held: { pending?: Promise<Answer> } = {};
    await a().holdUserLock(async (tx, pid) => {
      const pending = (async () => await a().store(body))();
      held.pending = pending;
      await waitForBlockedWrite(tx, pid, pending, 'the store');
      await tx.authSession.updateMany({ where: { userId: a().userId }, data: { revokedAt: new Date(), revokedReason: 'user-revoke' } });
    });
    expect((await (held.pending ?? Promise.reject(new Error('store never started')))).status).toBe(401);
    expect(await a().db.passkey.count({ where: { userId: a().userId } })).toBe(0);
  });

  it('AC-11: a stored passkey leaves one audit entry auth.passkey.manage "passkey added: <name>"', async () => {
    const before = await a().db.auditEntry.count({ where: { key: 'auth.passkey.manage' } });
    const { body } = await a().ready('Work phone');
    await a().store(body).expect(201);
    expect(await a().db.auditEntry.count({ where: { key: 'auth.passkey.manage' } })).toBe(before + 1);
    const entry = await a().db.auditEntry.findFirstOrThrow({ where: { key: 'auth.passkey.manage' }, orderBy: { createdAt: 'desc' } });
    expect(entry).toMatchObject({ resourceType: 'user', resourceId: a().userId, summary: 'passkey added: Work phone' });
    expect(JSON.stringify(entry)).not.toContain(body.credential.id as string);
  });

  it('a challenge id PostgreSQL cannot store answers 401, not 500', async () => {
    const { body } = await a().ready();
    await a().store({ ...body, challengeId: `x${String.fromCharCode(0)}` }).expect(401);
  });

  it('AC-12: the name "   " answers 400', async () => {
    const { body } = await a().ready('   ');
    await a().store(body).expect(400);
  });

  it('AC-13: a name of 101 characters answers 400', async () => {
    const { body } = await a().ready('n'.repeat(101));
    await a().store(body).expect(400);
  });

  it('trims the name', async () => {
    const { body } = await a().ready('  Padded  ');
    expect(data<{ name: string }>(await a().store(body).expect(201)).name).toBe('Padded');
  });

  it('answers 401 without a token', async () => {
    await request(a().server).post('/api/auth/passkeys').send({}).expect(401);
    await request(a().server).get('/api/auth/passkeys').expect(401);
  });
});

suite('passkey registration without WEB_PUBLIC_URL (PG)', undefined, (a) => {
  it('AC-14: POST /auth/passkeys answers 503 passkeysUnavailable', async () => {
    const res = await a().store({ challengeId: 'x', name: 'n', credential: {} }).expect(503);
    expect(res.body.message).toBe('Passkeys are not available on this server');
  });

  it('AC-15: GET /auth/passkeys answers 200', async () => {
    await a().list().expect(200);
  });
});
