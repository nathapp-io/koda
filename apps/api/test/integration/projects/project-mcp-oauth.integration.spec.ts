import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-mcp US-007 — Connect over real HTTP + Postgres.
 *
 * `POST /projects/:slug/mcp-servers/:serverId/oauth/connect` begins a browser sign-in and stores the begun
 * flow as one sealed, expiring pending row. `beginMcpOAuthSignIn` is stubbed: a real begin runs OAuth discovery
 * against the authorization server the MCP server's metadata names, which is not what this story decides — the
 * route's answer, the input the seam receives, the stored row, its seal, its expiry, the absence of an audit
 * entry and the permission gate are.
 *
 * One booted application for the whole file: the first registration is the installation's Owner (it holds
 * `project.mcp.connect`), and the 403 case is an ordinary `developer` project member, which does not. Every test
 * creates the project and the server it writes, so no test reads another's rows.
 *
 * Run: cd apps/api && bun run test:db:up &&
 *      bun run test:scoped test/integration/projects/project-mcp-oauth.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { Logger } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProjectMcpOAuthController } from '../../../src/projects/mcp/oauth/project-mcp-oauth.controller';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { ProviderCredentialsService } from '../../../src/fleet/provider-credentials/provider-credentials.service';
import { MCP_OAUTH_PENDING_TTL_MS } from '../../../src/projects/mcp/oauth/mcp-oauth.constants';
import { resetDb } from '../../helpers/reset-db';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

/** The stubbed nax-agent begin seam: no authorization server is reached by this file. */
const seams = vi.hoisted(() => ({ begin: vi.fn(), finish: vi.fn() }));

// The finish seam is stubbed beside the begin one: the OAuth service binds both when it loads, so a partial
// mock without it would fail this file at import (thread-mcp US-009 added the second seam).
vi.mock('@nathapp/nax-agent/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nathapp/nax-agent/mcp')>()),
  beginMcpOAuthSignIn: seams.begin,
  finishMcpOAuthSignIn: seams.finish,
}));

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const TEST_TIMEOUT_MS = 30_000;
const WEB_PUBLIC_URL = 'https://app.koda.test';
const AUTHORIZATION_URL = 'https://auth.example.com/authorize?x=1';
const SERVER_URL = 'https://mcp.example.com/mcp';
/** A vault master key for this suite's boot: 64 hex characters, the shape `LocalSecretStore` requires. */
const MASTER_KEY = 'abcdef0123456789'.repeat(4);

/**
 * Branch review B8: the refusal cases assert the error key, not only the status. `GlobalExceptionsFilter` renders
 * `projects.<key>.<code>` from the API's own English catalog, so reading the catalog back here makes a swapped or
 * generic refusal fail — which two 503s with different meanings could not do while both only said 503.
 */
function apiSentence(file: 'projects' | 'fleet', path: readonly string[]): string {
  const catalog = JSON.parse(readFileSync(join(__dirname, `../../../src/i18n/en/${file}.json`), 'utf8')) as unknown;
  const sentence = path.reduce<unknown>(
    (node, segment) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined),
    catalog,
  );
  if (typeof sentence !== 'string') throw new Error(`${file}: ${path.join('.')} is not a sentence`);
  return sentence;
}

/** The message the API answers for `projects.<path…>` (or `fleet.<path…>`), read from the English catalog. */
const refusal = (file: 'projects' | 'fleet', ...path: string[]): string => apiSentence(file, path);

/** The pending nax-agent answers: secret-grade, and what the stored row must open to. */
const PENDING = {
  serverUrl: SERVER_URL,
  redirectUri: `${WEB_PUBLIC_URL}/api/mcp-oauth/callback`,
  state: 'state-1',
  codeVerifier: 'verifier-1',
  discoveryState: { authorizationServerUrl: 'https://auth.example.com' },
};

interface ProjectBody {
  id: string;
  slug: string;
}

/** The one begun sign-in a Connect answered, as the stub recorded it. */
type BeginInput = {
  serverUrl: string;
  redirectUri: string;
  clientName: string;
  oauth?: Record<string, unknown>;
  pending?: Record<string, unknown>;
};

describeIntegration('thread-mcp US-007: MCP OAuth Connect (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let credentials: ProviderCredentialsService;
  const tokens: Record<string, string> = {};
  const userIds: Record<string, string> = {};
  let previousWebPublicUrl: string | undefined;
  let previousEncryptionKey: string | undefined;
  /** The pending object the stub answered for the current test. */
  let answeredPending: Record<string, unknown>;
  /** Every begun flow gets its own `state`: the column is unique, so two Connects cannot share one. */
  let begunCount = 0;

  const server = () => app.getHttpServer();
  const auth = (who: 'root' | 'member') => ({ Authorization: `Bearer ${tokens[who]}` });
  const generatedKey = (value: number): string => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    return `M${letters[Math.floor(value / 26) % 26]}${letters[value % 26]}`;
  };

  /** A fresh project per test: each of these cases owns the rows it writes. */
  const createProject = async (slug: string, key: string): Promise<ProjectBody> => {
    resetThrottle(app);
    const res = await request(server())
      .post('/api/projects').set(auth('root'))
      .send({ name: slug, slug, key })
      .expect(201);
    return data<ProjectBody>(res);
  };

  /** An `authorization_code` server, the only kind Connect may begin for. */
  const givenOAuthServer = async (projectId: string, serverId = 'docs') =>
    db.projectMcpServer.create({
      data: { projectId, serverId, url: SERVER_URL, authKind: 'oauth', oauthGrant: 'authorization_code' },
    });

  const connect = (slug: string, serverId = 'docs', who: 'root' | 'member' = 'root'): request.Test =>
    request(server()).post(`/api/projects/${slug}/mcp-servers/${serverId}/oauth/connect`).set(auth(who));

  const pendings = (serverRowId: string) =>
    db.projectMcpOAuthPending.findMany({ where: { serverRowId }, orderBy: { createdAt: 'asc' } });

  /** The one pending row of a server. A server with none is a failure, not an `undefined` to read past. */
  const onePending = async (serverRowId: string) => {
    const [row, ...rest] = await pendings(serverRowId);
    if (row === undefined || rest.length > 0) {
      throw new Error(`expected exactly one pending row for server ${serverRowId}, found ${rest.length + (row ? 1 : 0)}`);
    }
    return row;
  };

  const beginInput = (): BeginInput => seams.begin.mock.calls[0]?.[0] as BeginInput;

  beforeAll(async () => {
    // `EMAIL_CFG` is read during the boot, so the web URL is set before it and restored afterwards. The
    // vault is off unless its master key is set, and a begun sign-in is sealed with it.
    previousWebPublicUrl = process.env['WEB_PUBLIC_URL'];
    previousEncryptionKey = process.env['PROVIDER_CREDENTIAL_ENCRYPTION_KEY'];
    process.env['WEB_PUBLIC_URL'] = WEB_PUBLIC_URL;
    process.env['PROVIDER_CREDENTIAL_ENCRYPTION_KEY'] = MASTER_KEY;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    credentials = app.get(ProviderCredentialsService, { strict: false });

    // The first registration takes the installation's Owner seat, so root holds `project.mcp.connect`.
    const root = await request(server())
      .post('/api/auth/register')
      .send({ email: 'root@koda.test', name: 'Root', password: TEST_PASSWORD })
      .expect(201);
    const rootBody = data<{ accessToken: string; user: { id: string } }>(root);
    tokens['root'] = rootBody.accessToken;
    userIds['root'] = rootBody.user.id;

    // A plain member: `developer` reads the project and cannot begin an OAuth sign-in.
    resetThrottle(app);
    const member = await createMemberWithToken(server(), db, { email: 'developer@koda.test', name: 'developer' });
    tokens['member'] = member.token;
    userIds['member'] = member.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (previousWebPublicUrl === undefined) delete process.env['WEB_PUBLIC_URL'];
    else process.env['WEB_PUBLIC_URL'] = previousWebPublicUrl;
    if (previousEncryptionKey === undefined) delete process.env['PROVIDER_CREDENTIAL_ENCRYPTION_KEY'];
    else process.env['PROVIDER_CREDENTIAL_ENCRYPTION_KEY'] = previousEncryptionKey;
  });

  beforeEach(() => {
    seams.begin.mockReset();
    seams.begin.mockImplementation(async (input: BeginInput) => {
      answeredPending = {
        ...PENDING,
        state: `state-${++begunCount}`,
        serverUrl: input.serverUrl,
        redirectUri: input.redirectUri,
      };
      return { authorizationUrl: new URL(AUTHORIZATION_URL), pending: answeredPending };
    });
  });

  /** Adds the shared plain member to `slug` as a `developer`: it reads the project, it cannot connect. */
  const joinProject = async (slug: string): Promise<void> => {
    resetThrottle(app);
    await request(server())
      .post(`/api/projects/${slug}/members`).set(auth('root'))
      .send({ email: 'developer@koda.test', roleKey: 'developer' })
      .expect(201);
  };

  it('AC-1: POST connect answers 200 with the authorization url to navigate to', async () => {
    const project = await createProject('mcp-oauth-connect', 'MOC');
    await givenOAuthServer(project.id);

    const res = await connect('mcp-oauth-connect').expect(200);

    expect(data<{ authorizationUrl: string }>(res)).toEqual({ authorizationUrl: AUTHORIZATION_URL });
  }, TEST_TIMEOUT_MS);

  it('AC-2: begins the sign-in once with the callback redirect, the server url and the client name', async () => {
    const project = await createProject('mcp-oauth-begin', 'MOB');
    await givenOAuthServer(project.id);

    await connect('mcp-oauth-begin').expect(200);

    expect(seams.begin).toHaveBeenCalledTimes(1);
    expect(beginInput()).toMatchObject({
      redirectUri: `${WEB_PUBLIC_URL}/api/mcp-oauth/callback`,
      serverUrl: SERVER_URL,
      clientName: 'koda',
    });
  }, TEST_TIMEOUT_MS);

  it('AC-6: stores one pending row whose state and starter are the begun flow and the caller', async () => {
    const project = await createProject('mcp-oauth-pending', 'MOP');
    const row = await givenOAuthServer(project.id);

    await connect('mcp-oauth-pending').expect(200);

    const rows = await pendings(row.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: answeredPending['state'],
      startedById: userIds['root'],
      projectId: project.id,
    });
  }, TEST_TIMEOUT_MS);

  it('AC-7: expires the pending row 600 000 ms after the clock of the call', async () => {
    const project = await createProject('mcp-oauth-expiry', 'MOE');
    const row = await givenOAuthServer(project.id);

    const before = Date.now();
    await connect('mcp-oauth-expiry').expect(200);
    const after = Date.now();

    const stored = await onePending(row.id);
    // The clock the call ran on is somewhere in [before, after]: the TTL is added to it exactly.
    expect(stored.expiresAt.getTime()).toBeGreaterThanOrEqual(before + MCP_OAUTH_PENDING_TTL_MS);
    expect(stored.expiresAt.getTime()).toBeLessThanOrEqual(after + MCP_OAUTH_PENDING_TTL_MS);
  }, TEST_TIMEOUT_MS);

  it('AC-8: seals the pending flow so the stored payload opens to what the begin answered', async () => {
    const project = await createProject('mcp-oauth-sealed', 'MOS');
    const row = await givenOAuthServer(project.id);

    await connect('mcp-oauth-sealed').expect(200);

    const stored = await onePending(row.id);
    const opened = credentials.openSecret(stored.encryptedPending);
    expect(opened).not.toBeNull();
    // The pending is secret-grade (it holds the PKCE verifier), so the column is ciphertext, not JSON.
    expect(stored.encryptedPending).not.toContain(PENDING.codeVerifier);
    expect(JSON.parse(opened as string)).toEqual(answeredPending);
  }, TEST_TIMEOUT_MS);

  it('AC-9: answers 200 under the audit-coverage guard in throw mode and records no audit entry', async () => {
    const project = await createProject('mcp-oauth-audit', 'MOA');
    const row = await givenOAuthServer(project.id);
    // The guard refuses a write no audit entry covers; this proves the run below is in throw mode.
    await expectGuardActive(app);
    const before = await db.auditEntry.count();

    await connect('mcp-oauth-audit').expect(200);

    expect(await db.auditEntry.count()).toBe(before);
    expect(await db.auditEntry.count({ where: { resourceType: 'project_mcp_server', resourceId: row.id } })).toBe(0);
    expect(await pendings(row.id)).toHaveLength(1);
  }, TEST_TIMEOUT_MS);

  it('US-008 refuses a server not held by the project before begin', async () => {
    const project = await createProject('mcp-oauth-missing-server', 'MMS');
    const res = await connect('mcp-oauth-missing-server', 'foreign').expect(404);
    expect(res.body.ret).toBe(404);
    expect(res.body.message).toBe(refusal('projects', 'mcpServerNotFound', '404'));
    expect(seams.begin).not.toHaveBeenCalled();
  }, TEST_TIMEOUT_MS);

  it.each([
    ['client_credentials', 'oauth', 400],
    [null, 'static', 400],
  ] as const)('US-008 refuses noninteractive %s/%s Connect without begin', async (grant, authKind, status) => {
    const slug = `mcp-oauth-noninteractive-${begunCount++}`;
    const project = await createProject(slug, generatedKey(begunCount));
    const row = await db.projectMcpServer.create({
      data: { projectId: project.id, serverId: 'docs', url: SERVER_URL, authKind, oauthGrant: grant },
    });
    const res = await connect(slug).expect(status);
    // B8: the interactive refusal, not a configuration or vault one — all three are 400/503-class answers.
    expect(res.body.message).toBe(refusal('projects', 'mcpOAuthNotInteractive', '400'));
    expect(seams.begin).not.toHaveBeenCalled();
    expect(await pendings(row.id)).toHaveLength(0);
  }, TEST_TIMEOUT_MS);

  it('US-008 refuses a static server with vault disabled before the vault check', async () => {
    const slug = `mcp-oauth-static-vault-${begunCount++}`;
    const project = await createProject(slug, generatedKey(begunCount));
    const row = await db.projectMcpServer.create({
      data: { projectId: project.id, serverId: 'docs', url: SERVER_URL, authKind: 'static' },
    });
    const enabled = vi.spyOn(credentials, 'assertEnabled').mockImplementation(() => {
      throw new AppException(503, {}, 'fleet.providerCredentials.vaultOff', 503);
    });
    const res = await connect(slug).expect(400);
    expect(res.body.message).toBe(refusal('projects', 'mcpOAuthNotInteractive', '400'));
    expect(enabled).not.toHaveBeenCalled();
    expect(seams.begin).not.toHaveBeenCalled();
    expect(await pendings(row.id)).toHaveLength(0);
    enabled.mockRestore();
  }, TEST_TIMEOUT_MS);

  /**
   * B8: two different configuration failures, two different keys. Both answer 503, so only the message tells a
   * vault that is off from a `WEB_PUBLIC_URL` that is unset — and a swapped or generic refusal fails here.
   */
  it('US-008 answers vault-off and missing-web-url refusals without beginning', async () => {
    const slug = `mcp-oauth-config-refusal-${begunCount++}`;
    const project = await createProject(slug, generatedKey(begunCount));
    const row = await givenOAuthServer(project.id);
    const assertEnabled = vi.spyOn(credentials, 'assertEnabled').mockImplementation(() => {
      throw new AppException(503, {}, 'fleet.providerCredentials.vaultOff', 503);
    });
    const vaultOff = await connect(slug).expect(503);
    expect(vaultOff.body.ret).toBe(503);
    expect(vaultOff.body.message).toBe(apiSentence('fleet', ['providerCredentials', 'vaultOff', '503']));
    assertEnabled.mockRestore();
    const controller = app.get(ProjectMcpOAuthController, { strict: false });
    const emailConfig = (controller as unknown as { email: { webPublicUrl: string | null } }).email;
    const savedUrl = emailConfig.webPublicUrl;
    emailConfig.webPublicUrl = null;
    try {
      const noWebUrl = await connect(slug).expect(503);
      expect(noWebUrl.body.ret).toBe(503);
      expect(noWebUrl.body.message).toBe(apiSentence('projects', ['mcpOAuthWebUrlMissing', '503']));
      // The two refusals are different keys: whichever way round they arrive, one message cannot stand for both.
      expect(noWebUrl.body.message).not.toBe(vaultOff.body.message);
    } finally {
      emailConfig.webPublicUrl = savedUrl;
    }
    expect(seams.begin).not.toHaveBeenCalled();
    expect(await pendings(row.id)).toHaveLength(0);
  }, TEST_TIMEOUT_MS);

  it.each([
    ['begin throws', async () => { throw new Error('discovery failed'); }],
    ['javascript authorization URL', async () => ({ authorizationUrl: new URL('javascript:alert(1)'), pending: PENDING })],
    ['http authorization URL', async () => ({ authorizationUrl: new URL('http://auth.example.com/a'), pending: PENDING })],
  ])('US-008 refuses %s without pending rows', async (_label, implementation) => {
    const slug = `mcp-oauth-begin-failure-${begunCount++}`;
    const project = await createProject(slug, generatedKey(begunCount));
    const row = await givenOAuthServer(project.id);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    seams.begin.mockImplementationOnce(implementation as never);
    const res = await connect(slug).expect(502);
    // B8: an invalid authorization protocol is the same refusal as a failed discovery, and it is that one.
    expect(res.body.ret).toBe(502);
    expect(res.body.message).toBe(refusal('projects', 'mcpOAuthBeginFailed', '502'));
    expect(await pendings(row.id)).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  }, TEST_TIMEOUT_MS);

  /**
   * Branch review B1: OAuth discovery takes seconds, and a settings PATCH (`project.update`, approval-gated) can
   * commit inside that window. The pending row would be created after the edit, so its `createdAt` would be newer
   * than the new `endpointChangedAt` and the callback's fence would pass — connecting the new endpoint with the
   * old endpoint's token. The begin's write now checks the versions it captured under the server row's lock, so
   * nothing is stored and Connect answers the begin refusal.
   */
  it('B1: an endpoint edit during the begin stores no pending row and answers 502', async () => {
    const project = await createProject('mcp-oauth-begin-race', 'MOR');
    const row = await givenOAuthServer(project.id);
    let releaseBegin!: () => void;
    const beginHeld = new Promise<void>((resolve) => { releaseBegin = resolve; });
    let beginEntered!: () => void;
    const entered = new Promise<void>((resolve) => { beginEntered = resolve; });
    seams.begin.mockImplementationOnce(async (input: BeginInput) => {
      beginEntered();
      await beginHeld;
      return {
        authorizationUrl: new URL(AUTHORIZATION_URL),
        pending: { ...PENDING, state: `state-race-${++begunCount}`, serverUrl: input.serverUrl },
      };
    });

    const pending502 = connect('mcp-oauth-begin-race').expect(502).then((res) => res);
    await entered;
    // The committed effect of a settings PATCH landing mid-begin: a new endpoint marker (and the PATCH's own
    // pending purge).
    await db.projectMcpServer.update({ where: { id: row.id }, data: { endpointChangedAt: new Date() } });
    releaseBegin();
    const res = await pending502;

    expect(res.body.message).toBe(refusal('projects', 'mcpOAuthBeginFailed', '502'));
    expect(await pendings(row.id)).toHaveLength(0);
  }, TEST_TIMEOUT_MS);

  it('AC-13: failed reconnect preserves the exact connected session snapshot', async () => {
    const project = await createProject('mcp-oauth-reconnect-failure', 'MRF');
    const row = await givenOAuthServer(project.id);
    await db.projectMcpOAuthSession.create({
      data: {
        serverRowId: row.id, status: 'connected', encryptedEntry: 'sealed-entry-snapshot',
        encryptedAccessToken: 'sealed-access-snapshot', accessTokenFingerprint: 'fingerprint-snapshot',
        connectedById: userIds['root'], connectedAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    const before = await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: row.id } });
    seams.begin.mockRejectedValueOnce(new Error('discovery failed'));
    await connect('mcp-oauth-reconnect-failure').expect(502);
    const after = await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: row.id } });
    expect(after).toEqual(before);
    expect(await pendings(row.id)).toHaveLength(0);
  }, TEST_TIMEOUT_MS);

  it('AC-1: DELETE disconnect answers 204 when a session exists', async () => {
    const project = await createProject('mcp-oauth-disconnect-status', 'MDS');
    const row = await givenOAuthServer(project.id);
    await db.projectMcpOAuthSession.create({ data: { serverRowId: row.id, status: 'connected' } });

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/docs/oauth`).set(auth('root')).expect(204);
  }, TEST_TIMEOUT_MS);

  it('AC-2: disconnect deletes the session row', async () => {
    const project = await createProject('mcp-oauth-disconnect-session', 'MTW');
    const row = await givenOAuthServer(project.id);
    await db.projectMcpOAuthSession.create({ data: { serverRowId: row.id, status: 'connected' } });

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/docs/oauth`).set(auth('root')).expect(204);
    expect(await db.projectMcpOAuthSession.findUnique({ where: { serverRowId: row.id } })).toBeNull();
    // Branch review B4: the same transaction advances the sign-in generation, so a callback already exchanging
    // its code cannot reconnect the server afterwards.
    expect((await db.projectMcpServer.findUniqueOrThrow({ where: { id: row.id } })).oauthGeneration).toBe(1);
  }, TEST_TIMEOUT_MS);

  it('AC-3: disconnect deletes the server pending sign-in row', async () => {
    const project = await createProject('mcp-oauth-disconnect-pending', 'MDP');
    const row = await givenOAuthServer(project.id);
    await db.projectMcpOAuthPending.create({ data: {
      state: `disconnect-${begunCount++}`, serverRowId: row.id, projectId: project.id, startedById: userIds['root'],
      encryptedPending: 'sealed', expiresAt: new Date(Date.now() + 60_000),
    } });
    await db.projectMcpOAuthSession.create({ data: { serverRowId: row.id, status: 'connected' } });

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/docs/oauth`).set(auth('root')).expect(204);
    expect(await pendings(row.id)).toHaveLength(0);
  }, TEST_TIMEOUT_MS);

  it('AC-4: disconnect audits the session deletion with the route key and summary', async () => {
    const project = await createProject('mcp-oauth-disconnect-audit', 'MDA');
    const row = await givenOAuthServer(project.id);
    await db.projectMcpOAuthSession.create({ data: { serverRowId: row.id, status: 'connected' } });

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/docs/oauth`).set(auth('root')).expect(204);
    const entries = await db.auditEntry.findMany({ where: { resourceId: row.id, resourceType: 'project_mcp_server' } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'project.mcp.connect',
      summary: 'disconnected oauth for mcp server docs',
    });
  }, TEST_TIMEOUT_MS);

  it('AC-5: disconnect without a session answers 204 when pending exists', async () => {
    const project = await createProject('mcp-oauth-disconnect-no-session-status', 'MNS');
    const row = await givenOAuthServer(project.id);
    await db.projectMcpOAuthPending.create({ data: {
      state: `disconnect-${begunCount++}`, serverRowId: row.id, projectId: project.id, startedById: userIds['root'],
      encryptedPending: 'sealed', expiresAt: new Date(Date.now() + 60_000),
    } });

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/docs/oauth`).set(auth('root')).expect(204);
  }, TEST_TIMEOUT_MS);

  it('AC-6: disconnect without a session removes pending rows', async () => {
    const project = await createProject('mcp-oauth-disconnect-no-session-pending', 'MNP');
    const row = await givenOAuthServer(project.id);
    await db.projectMcpOAuthPending.create({ data: {
      state: `disconnect-${begunCount++}`, serverRowId: row.id, projectId: project.id, startedById: userIds['root'],
      encryptedPending: 'sealed', expiresAt: new Date(Date.now() + 60_000),
    } });

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/docs/oauth`).set(auth('root')).expect(204);
    expect(await pendings(row.id)).toHaveLength(0);
  }, TEST_TIMEOUT_MS);

  it('AC-7: no-session cleanup runs under audit-coverage throw mode and records no audit', async () => {
    const project = await createProject('mcp-oauth-disconnect-bookkeeping', 'MDB');
    const row = await givenOAuthServer(project.id);
    await db.projectMcpOAuthPending.create({ data: {
      state: `disconnect-${begunCount++}`, serverRowId: row.id, projectId: project.id, startedById: userIds['root'],
      encryptedPending: 'sealed', expiresAt: new Date(Date.now() + 60_000),
    } });
    await expectGuardActive(app);
    const before = await db.auditEntry.count();

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/docs/oauth`).set(auth('root')).expect(204);
    expect(await pendings(row.id)).toHaveLength(0);
    expect(await db.auditEntry.count()).toBe(before);
  }, TEST_TIMEOUT_MS);

  it('AC-8: disconnect by a user without project.mcp.connect answers 403', async () => {
    const project = await createProject('mcp-oauth-disconnect-forbidden', 'MDF');
    await givenOAuthServer(project.id);
    await joinProject(project.slug);

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/docs/oauth`).set(auth('member')).expect(403);
  }, TEST_TIMEOUT_MS);

  it('AC-9: disconnect for a server outside the project answers the MCP server 404', async () => {
    const project = await createProject('mcp-oauth-disconnect-missing', 'MDM');

    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/foreign/oauth`).set(auth('root')).expect(404);
  }, TEST_TIMEOUT_MS);

  it('AC-10: connect by a member without project.mcp.connect answers 403, and begins nothing', async () => {
    const project = await createProject('mcp-oauth-forbidden', 'MOF');
    const row = await givenOAuthServer(project.id);
    await joinProject('mcp-oauth-forbidden');

    await connect('mcp-oauth-forbidden', 'docs', 'member').expect(403);

    expect(seams.begin).not.toHaveBeenCalled();
    expect(await pendings(row.id)).toHaveLength(0);
  }, TEST_TIMEOUT_MS);
});
