import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { MembershipService } from '../../../src/permissions/membership.service';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

/**
 * thread-mcp US-002 — the instance MCP host allowlist, on real PostgreSQL.
 *
 * Every case goes through the booted API (real guards, pipes, filters and i18n), because what the story
 * adds is a contract: two gated routes, the grammar their answers obey, and the two-factor setting they
 * must leave alone. The rule itself is unit-tested next to its source (`src/projects/mcp`).
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/instance-mcp-hosts.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 60_000;

/** A valid 64-hex master key, so the two-factor setting can be turned on in AC-11. */
const MASTER_KEY = '0123456789abcdef'.repeat(4);
const KEY_VARIABLE = 'TWO_FACTOR_ENCRYPTION_KEY';

/** The row both settings live in: one row, id `default`, never inserted by a migration. */
const SETTING_ID = 'default';

/** What both allowlist routes answer. */
interface HostsBody {
  hosts: string[];
}

/** What `GET /api/admin/security` answers. */
interface SettingBody {
  requireTwoFactor: boolean;
}

/** A signed-in account: the row id, its email and the access token its login issued. */
interface Account {
  id: string;
  email: string;
  token: string;
}

describeDb('instance MCP host allowlist (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let admin: Account;
  let member: Account;

  const auth = (account: Account) => ({ Authorization: `Bearer ${account.token}` });
  const readHosts = (account: Account) => request(server).get('/api/admin/security/mcp-hosts').set(auth(account));
  const patchHosts = (body: unknown, account: Account) =>
    request(server).patch('/api/admin/security/mcp-hosts').set(auth(account)).send(body);
  const readSetting = (account: Account) => request(server).get('/api/admin/security').set(auth(account));
  const patchSetting = (body: unknown, account: Account) =>
    request(server).patch('/api/admin/security').set(auth(account)).send(body);
  const storedSetting = () => db.instanceSecuritySetting.findUnique({ where: { id: SETTING_ID } });

  /** Creates an account directly, binds it (plus the global `admin` role when asked) and signs it in. */
  const createAccount = async (globalAdmin: boolean): Promise<Account> => {
    const email = `${randomUUID()}@example.test`;
    const user = await db.user.create({
      data: { email, name: 'MCP Hosts User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    await grantBaseline(db, { type: 'USER', id: user.id });
    if (globalAdmin) await grantRole(db, { type: 'USER', id: user.id }, 'admin', null);
    resetThrottle(app);
    const pair = data<{ accessToken: string }>(
      await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200),
    );
    return { id: user.id, email, token: pair.accessToken };
  };

  beforeAll(async () => {
    await resetDb();
    // The encryption key is read once at boot, and AC-11 turns enforcement on to prove the allowlist
    // write leaves the value alone.
    const previous = process.env[KEY_VARIABLE];
    process.env[KEY_VARIABLE] = MASTER_KEY;
    try {
      app = await bootHttpApp({ registrationEnabled: false, ownerEmail: null });
    } finally {
      if (previous === undefined) delete process.env[KEY_VARIABLE];
      else process.env[KEY_VARIABLE] = previous;
    }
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

  it('AC-1: GET /api/admin/security/mcp-hosts as a global admin answers an empty allowlist', async () => {
    const response = await readHosts(admin).expect(200);

    expect(data<HostsBody>(response)).toEqual({ hosts: [] });
  });

  it('AC-2: PATCH stores the canonical form of each entry and answers it', async () => {
    const response = await patchHosts({ hosts: ['MCP.lan:8080', '10.0.0.5', '[FD00:0::5]:8443'] }, admin)
      .expect(200);

    expect(data<HostsBody>(response)).toEqual({ hosts: ['mcp.lan:8080', '10.0.0.5', '[fd00::5]:8443'] });
    expect((await storedSetting())?.mcpPrivateHosts).toEqual(['mcp.lan:8080', '10.0.0.5', '[fd00::5]:8443']);
  });

  it('AC-3: PATCH removes duplicate entries', async () => {
    const response = await patchHosts({ hosts: ['mcp.lan', 'mcp.lan'] }, admin).expect(200);

    expect(data<HostsBody>(response)).toEqual({ hosts: ['mcp.lan'] });
  });

  it('AC-4: PATCH refuses an entry carrying a scheme', async () => {
    const response = await patchHosts({ hosts: ['https://mcp.lan'] }, admin).expect(400);

    // The validation filter translates the DTO's message key, so the answer names the entry rule.
    expect(response.body).toMatchObject({
      ret: -2,
      message: 'Each entry must be a host, host:port, [ipv6] or [ipv6]:port',
    });
    expect(await storedSetting()).toBeNull();
  });

  it('AC-5: PATCH refuses an entry carrying a path', async () => {
    await patchHosts({ hosts: ['mcp.lan/x'] }, admin).expect(400);

    expect(await storedSetting()).toBeNull();
  });

  it('AC-6: PATCH refuses an unbracketed IPv6 entry', async () => {
    await patchHosts({ hosts: ['fd00::5'] }, admin).expect(400);

    expect(await storedSetting()).toBeNull();
  });

  it('AC-7: PATCH refuses an entry whose port is above 65535', async () => {
    await patchHosts({ hosts: ['mcp.lan:70000'] }, admin).expect(400);

    expect(await storedSetting()).toBeNull();
  });

  // Review B10: a host is a sequence of non-empty labels, and no label starts or ends with a hyphen. Both entries
  // parse as URLs, so the route is the only thing that refuses them.
  it('B10: PATCH refuses an entry with an empty label', async () => {
    await patchHosts({ hosts: ['mcp..lan'] }, admin).expect(400);

    expect(await storedSetting()).toBeNull();
  });

  it('B10: PATCH refuses an entry whose label starts with a hyphen', async () => {
    await patchHosts({ hosts: ['mcp.-lan'] }, admin).expect(400);

    expect(await storedSetting()).toBeNull();
  });

  it('AC-8: PATCH refuses more than 50 hosts', async () => {
    const hosts = Array.from({ length: 51 }, (_, index) => `host${index}.lan`);

    const response = await patchHosts({ hosts }, admin).expect(400);

    // The limit's message carries its argument, so the client is told the number it must stay under.
    expect(response.body).toMatchObject({ ret: -2, message: 'At most 50 hosts may be allowed' });
    expect(await storedSetting()).toBeNull();
  });

  it('AC-9: PATCH as a user without instance.security.update answers 403 and writes nothing', async () => {
    const response = await patchHosts({ hosts: ['mcp.lan'] }, member).expect(403);

    expect(response.body).toMatchObject({ ret: 40003 });
    expect(await storedSetting()).toBeNull();
  });

  it('AC-10: GET as a user without instance.security.read answers 403', async () => {
    const response = await readHosts(member).expect(403);

    expect(response.body).toMatchObject({ ret: 40003 });
  });

  it('AC-11: the two-factor setting answers the same value after the allowlist is replaced', async () => {
    await patchSetting({ requireTwoFactor: true }, admin).expect(200);
    const before = data<SettingBody>(await readSetting(admin).expect(200));

    await patchHosts({ hosts: ['mcp.lan'] }, admin).expect(200);
    const after = data<SettingBody>(await readSetting(admin).expect(200));

    expect(before).toEqual({ requireTwoFactor: true });
    expect(after).toEqual(before);
    expect((await storedSetting())?.requireTwoFactor).toBe(true);
  });

  it('reads back the list a PATCH stored', async () => {
    await patchHosts({ hosts: ['mcp.lan:8080'] }, admin).expect(200);

    expect(data<HostsBody>(await readHosts(admin).expect(200))).toEqual({ hosts: ['mcp.lan:8080'] });
  });

  it('replaces the list rather than adding to it', async () => {
    await patchHosts({ hosts: ['mcp.lan', 'other.lan'] }, admin).expect(200);

    await patchHosts({ hosts: ['other.lan'] }, admin).expect(200);

    expect(data<HostsBody>(await readHosts(admin).expect(200))).toEqual({ hosts: ['other.lan'] });
  });

  it('an empty list clears the allowlist and keeps the two-factor setting', async () => {
    await patchHosts({ hosts: ['mcp.lan'] }, admin).expect(200);

    await patchHosts({ hosts: [] }, admin).expect(200);

    expect(data<HostsBody>(await readHosts(admin).expect(200))).toEqual({ hosts: [] });
    expect((await storedSetting())?.requireTwoFactor).toBe(false);
  });

  it('records one instance.security.update audit entry for the allowlist write', async () => {
    const before = await db.auditEntry.count({ where: { key: 'instance.security.update' } });

    await patchHosts({ hosts: ['mcp.lan', '10.0.0.5'] }, admin).expect(200);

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
      summary: 'mcpPrivateHosts: mcp.lan, 10.0.0.5',
    });
  });

  it('refuses a body whose hosts field is not a list', async () => {
    await patchHosts({ hosts: 'mcp.lan' }, admin).expect(400);

    expect(await storedSetting()).toBeNull();
  });
});
