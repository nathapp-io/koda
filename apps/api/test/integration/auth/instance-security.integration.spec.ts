import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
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
 * account-2fa US-007 — the approval-gated instance security setting, on real PostgreSQL.
 *
 * Every case goes through the booted API (real guards, pipes, filters and i18n). The encryption key is
 * read once at boot, so AC-5 needs its own application: the file boots one app with
 * `TWO_FACTOR_ENCRYPTION_KEY` set and a second one with it unset, each with its own database reset.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/instance-security.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;

/** A valid 64-hex master key, the shape `env.validation.ts` accepts. */
const MASTER_KEY = '0123456789abcdef'.repeat(4);
const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';
/** The row the setting lives in: one row, id `default`, never inserted by a migration. */
const SETTING_ID = 'default';

/** What the two routes answer: the setting, and the account status that reads it. */
interface SettingBody {
  requireTwoFactor: boolean;
}
interface StatusBody {
  enabled: boolean;
  available: boolean;
  required: boolean;
  recoveryCodesRemaining: number;
}

/** A signed-in account: the row id, its email and the access token its login issued. */
interface Account {
  id: string;
  email: string;
  token: string;
}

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

describeDb('instance security setting with the encryption key set (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let admin: Account;
  let member: Account;

  const auth = (account: Account) => ({ Authorization: `Bearer ${account.token}` });
  const read = (account: Account) => request(server).get('/api/admin/security').set(auth(account));
  const patch = (body: unknown, account: Account) =>
    request(server).patch('/api/admin/security').set(auth(account)).send(body);
  const status = (account: Account) => request(server).get('/api/auth/2fa').set(auth(account));
  const storedSetting = () => db.instanceSecuritySetting.findUnique({ where: { id: SETTING_ID } });

  /** Creates an account directly, binds it (plus the global `admin` role when asked) and signs it in. */
  const createAccount = async (globalAdmin: boolean): Promise<Account> => {
    const email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'Security User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    await grantBaseline(db, { type: 'USER', id: user.id });
    if (globalAdmin) await grantRole(db, { type: 'USER', id: user.id }, 'admin', null);
    resetThrottle(app);
    const pair = data<{ accessToken: string }>(
      await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200),
    );
    return { id: user.id, email, token: pair.accessToken };
  };

  /** An agent that holds exactly `instance.security.update` and must wait for approval; answers its API key. */
  const waitingAgent = async (): Promise<string> => {
    // A human satisfies every mode, so the requester is an agent that holds exactly this key globally.
    const rawKey = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await db.agent.create({
      data: {
        name: 'Security agent',
        slug: randomUUID(),
        status: 'ACTIVE',
        apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex'),
      },
    });
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['instance.security.update'], null);
    await app.get(PermissionCache).invalidate();
    await seedWaitPolicy(db, 'instance.security.update', null);
    return rawKey;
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
    resetThrottle(app);
    // Neither migration inserts a row, and every case starts from the state a fresh install is in.
    await db.instanceSecuritySetting.deleteMany();
    await db.approvalPolicy.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalDecision.deleteMany();
    admin = await createAccount(true);
    member = await createAccount(false);
    // The bindings above were written with the fixture helper, which does not touch the cache.
    await app.get(MembershipService).invalidatePermissions();
  });

  it('AC-1: GET /api/admin/security as a global admin answers { requireTwoFactor: false } with no row', async () => {
    const response = await read(admin).expect(200);

    expect(data<SettingBody>(response)).toEqual({ requireTwoFactor: false });
    expect(await storedSetting()).toBeNull();
  });

  it('AC-2: PATCH { requireTwoFactor: true } as a global admin answers 200 with the setting on', async () => {
    const response = await patch({ requireTwoFactor: true }, admin).expect(200);

    expect(data<SettingBody>(response)).toEqual({ requireTwoFactor: true });
    expect((await storedSetting())?.requireTwoFactor).toBe(true);
  });

  it('AC-3: GET /api/admin/security answers the setting the PATCH stored', async () => {
    await patch({ requireTwoFactor: true }, admin).expect(200);

    const response = await read(admin).expect(200);

    expect(data<SettingBody>(response)).toEqual({ requireTwoFactor: true });
  });

  it('AC-4: the PATCH writes one instance.security.update audit entry with the value summary', async () => {
    // Earlier cases in this file PATCH too, so the assertion is one more entry, not the only one.
    const before = await db.auditEntry.count({ where: { key: 'instance.security.update' } });

    await patch({ requireTwoFactor: true }, admin).expect(200);

    expect(await db.auditEntry.count({ where: { key: 'instance.security.update' } })).toBe(before + 1);
    const [entry] = await db.auditEntry.findMany({
      where: { key: 'instance.security.update' },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    expect(entry).toMatchObject({
      key: 'instance.security.update',
      resourceType: 'instance',
      resourceId: 'default',
      projectId: null,
      summary: 'requireTwoFactor: true',
    });
  });

  it('AC-6: GET /api/admin/security as a user without a global binding answers 403', async () => {
    const response = await read(member).expect(403);

    expect(response.body).toMatchObject({ ret: 40003 });
  });

  it('AC-7: PATCH as a user without a global binding answers 403 and leaves the setting unchanged', async () => {
    const response = await patch({ requireTwoFactor: true }, member).expect(403);

    expect(response.body).toMatchObject({ ret: 40003 });
    expect(await storedSetting()).toBeNull();
  });

  it('AC-8: PATCH { requireTwoFactor: "yes" } answers 400 and writes nothing', async () => {
    await patch({ requireTwoFactor: 'yes' }, admin).expect(400);

    expect(await storedSetting()).toBeNull();
  });

  it('AC-9: a global approval policy answers 202 and leaves the setting unchanged', async () => {
    const rawKey = await waitingAgent();

    const response = await request(server)
      .patch('/api/admin/security')
      .set({ Authorization: `Bearer ${rawKey}` })
      .send({ requireTwoFactor: true })
      .expect(202);

    expect(data<{ permissionKey: string; projectId: string | null }>(response)).toMatchObject({
      permissionKey: 'instance.security.update',
      projectId: null,
    });
    expect(await storedSetting()).toBeNull();
  });

  describe('the PIN rule for passkey sign-in', () => {
    const PASSKEYS = '/api/admin/security/passkeys';

    it('answers on with no row, and 403 to a user without a global binding', async () => {
      const response = await request(server).get(PASSKEYS).set(auth(admin)).expect(200);
      expect(data<object>(response)).toEqual({ requirePasskeyVerification: true });
      expect(await storedSetting()).toBeNull();
      await request(server).get(PASSKEYS).set(auth(member)).expect(403);
    });

    it('stays on in a row another setting created', async () => {
      await patch({ requireTwoFactor: true }, admin).expect(200);
      expect((await storedSetting())?.requirePasskeyVerification).toBe(true);
    });

    it('a change leaves the two other settings alone and writes one audit entry', async () => {
      await db.instanceSecuritySetting.create({ data: { id: SETTING_ID, requireTwoFactor: true, mcpPrivateHosts: ['mcp.lan'] } });
      const where = { key: 'instance.security.update', summary: 'requirePasskeyVerification: false' };
      const before = await db.auditEntry.count({ where });

      await request(server).patch(PASSKEYS).set(auth(admin)).send({ requirePasskeyVerification: false }).expect(200);

      expect(await storedSetting()).toMatchObject({
        requirePasskeyVerification: false, requireTwoFactor: true, mcpPrivateHosts: ['mcp.lan'],
      });
      expect(await db.auditEntry.count({ where })).toBe(before + 1);
    });

    it('an agent waits for approval, and the approval applies exactly this change', async () => {
      const rawKey = await waitingAgent();
      const pending = await request(server).patch(PASSKEYS).set({ Authorization: `Bearer ${rawKey}` })
        .send({ requirePasskeyVerification: false }).expect(202);
      expect(await storedSetting()).toBeNull();

      const decided = await request(server).post(`/api/approvals/${data<{ id: string }>(pending).id}/decisions`)
        .set(auth(admin)).send({ decision: 'approve' }).expect(200);

      expect(data<{ status: string }>(decided).status).toBe('executed');
      expect(await storedSetting()).toMatchObject({
        requirePasskeyVerification: false, requireTwoFactor: false, mcpPrivateHosts: [],
      });
    });
  });

  it('AC-10: GET /api/auth/2fa answers required true after the setting is turned on', async () => {
    await patch({ requireTwoFactor: true }, admin).expect(200);

    const response = await status(member).expect(200);

    expect(data<StatusBody>(response).required).toBe(true);
  });

  it('AC-12: the account status keeps its other three fields and answers required false with no row', async () => {
    const response = await status(member).expect(200);

    expect(data<StatusBody>(response)).toEqual({
      enabled: false,
      available: true,
      required: false,
      recoveryCodesRemaining: 0,
    });
  });
});

describeDb('instance security setting without the encryption key (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let admin: Account;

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
    const email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'No Key Admin', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    await grantBaseline(db, { type: 'USER', id: user.id });
    await grantRole(db, { type: 'USER', id: user.id }, 'admin', null);
    await app.get(MembershipService).invalidatePermissions();
    resetThrottle(app);
    const pair = data<{ accessToken: string }>(
      await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200),
    );
    admin = { id: user.id, email, token: pair.accessToken };
  });

  it('AC-5: PATCH { requireTwoFactor: true } without the key answers 503 and leaves the setting false', async () => {
    const response = await request(server)
      .patch('/api/admin/security')
      .set({ Authorization: `Bearer ${admin.token}` })
      .send({ requireTwoFactor: true })
      .expect(503);

    expect(response.body.message).toBe('Two-factor authentication is not available on this server');
    expect(await db.instanceSecuritySetting.findUnique({ where: { id: SETTING_ID } })).toBeNull();
  });
});
