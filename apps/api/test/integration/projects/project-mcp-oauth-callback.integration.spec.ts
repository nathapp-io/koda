import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-mcp US-009 — the OAuth callback's success path over real HTTP + Postgres.
 *
 * `GET /api/mcp-oauth/callback?code&state&iss&error` redeems one pending sign-in into an encrypted, audited
 * session and answers a 302 to the project's settings tab. `finishMcpOAuthSignIn` is stubbed: a real finish
 * exchanges the code at the authorization server the MCP server's metadata names, which is not what this story
 * decides — the redirect, the session the callback stores, the seal of both of its secrets, the entry's expiry,
 * the audit entry, the single-use pending row and the rollback of a failed audit are.
 *
 * One booted application for the whole file: the first registration is the installation's Owner (it holds
 * `project.mcp.connect`). Every test creates the project, the server and the pending row it writes, so no test
 * reads another's rows.
 *
 * Run: cd apps/api && bun run test:db:up &&
 *      bun run test:scoped test/integration/projects/project-mcp-oauth-callback.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { ProviderCredentialsService } from '../../../src/fleet/provider-credentials/provider-credentials.service';
import { PROVIDER_CREDENTIALS_CFG, type IProviderCredentialsConfig } from '../../../src/config/provider-credentials.config';
import { MCP_OAUTH_PENDING_TTL_MS } from '../../../src/projects/mcp/oauth/mcp-oauth.constants';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

/** The stubbed nax-agent finish seam: no authorization server is reached by this file. */
const seams = vi.hoisted(() => ({ finish: vi.fn() }));

vi.mock('@nathapp/nax-agent/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nathapp/nax-agent/mcp')>()),
  finishMcpOAuthSignIn: seams.finish,
}));

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const TEST_TIMEOUT_MS = 30_000;
const SERVER_URL = 'https://mcp.example.com/mcp';
const REDIRECT_URI = 'https://app.koda.test/api/mcp-oauth/callback';
/** The entry's own stamp: the access token's expiry is measured from it. */
const SAVED_AT = '2026-09-30T10:00:00.000Z';
/** A vault master key for this suite's boot: 64 hex characters, the shape `LocalSecretStore` requires. */
const MASTER_KEY = 'abcdef0123456789'.repeat(4);

/** The begun sign-in a Connect stored: secret-grade, and what the callback must open to. */
const PENDING = {
  serverUrl: SERVER_URL,
  redirectUri: REDIRECT_URI,
  state: 's',
  codeVerifier: 'verifier-1',
  discoveryState: { authorizationServerUrl: 'https://auth.example.com' },
};

/** The entry the stub answers: the SDK's token set, with the access token's lifetime in seconds. */
const ENTRY = {
  url: SERVER_URL,
  issuer: 'https://auth.example.com',
  clientInformation: { client_id: 'c1' },
  redirectUri: REDIRECT_URI,
  tokens: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 },
  savedAt: SAVED_AT,
};

interface ProjectBody {
  id: string;
  slug: string;
}

/** The one finish a callback made, as the stub recorded it. */
type FinishInput = {
  pending: Record<string, unknown>;
  callback: Record<string, unknown>;
  clientName: string;
  fetch: unknown;
  oauth?: Record<string, unknown>;
};

describeIntegration('thread-mcp US-009: MCP OAuth callback success (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let credentials: ProviderCredentialsService;
  let rootToken: string;
  let rootUserId: string;
  let previousEncryptionKey: string | undefined;
  /** Every scenario gets its own slug and key: the columns are unique, so two projects cannot share one. */
  let scenarios = 0;

  const server = () => app.getHttpServer();
  const auth = () => ({ Authorization: `Bearer ${rootToken}` });
  const generatedKey = (value: number): string => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    return `C${letters[Math.floor(value / 26) % 26]}${letters[value % 26]}`;
  };

  const createProject = async (index: number): Promise<ProjectBody> => {
    resetThrottle(app);
    const slug = `mcp-oauth-callback-${index}`;
    const res = await request(server())
      .post('/api/projects').set(auth())
      .send({ name: slug, slug, key: generatedKey(index) })
      .expect(201);
    return data<ProjectBody>(res);
  };

  /** An `authorization_code` server: the only kind a sign-in can be finished for. */
  const givenOAuthServer = async (projectId: string, serverId = 'docs') =>
    db.projectMcpServer.create({
      data: { projectId, serverId, url: SERVER_URL, authKind: 'oauth', oauthGrant: 'authorization_code' },
    });

  /** The begun sign-in Connect would have stored for this server, sealed with the suite's vault key. */
  const givenPending = async (serverRowId: string, projectId: string, state = PENDING.state) =>
    db.projectMcpOAuthPending.create({
      data: {
        state,
        serverRowId,
        projectId,
        startedById: rootUserId,
        encryptedPending: credentials.sealSecret(JSON.stringify(PENDING)).encryptedKey,
        expiresAt: new Date(Date.now() + MCP_OAUTH_PENDING_TTL_MS),
      },
    });

  const callback = (query: string, token = rootToken) =>
    request(server()).get(`/api/mcp-oauth/callback?${query}`).set({ Authorization: `Bearer ${token}` });
  const sessionOf = (serverRowId: string) =>
    db.projectMcpOAuthSession.findUnique({ where: { serverRowId } });

  const oneSessionOf = async (serverRowId: string) => {
    const rows = await db.projectMcpOAuthSession.findMany({ where: { serverRowId } });
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (row === undefined) throw new Error(`no session row for server ${serverRowId}`);
    return row;
  };

  const finishInput = (): FinishInput => seams.finish.mock.calls[0]?.[0] as FinishInput;

  /**
   * One complete success scenario: a project, its OAuth server, the pending row Connect stored, and the
   * callback the browser makes. Answers what the assertions read, so each test owns the rows it writes.
   */
  const givenCallback = async (entry: Record<string, unknown> = ENTRY) => {
    const index = ++scenarios;
    const project = await createProject(index);
    const serverRow = await givenOAuthServer(project.id);
    await givenPending(serverRow.id, project.id);
    seams.finish.mockResolvedValueOnce(entry);

    const res = await callback(`code=c&state=${PENDING.state}`);

    return { project, serverRow, res };
  };

  beforeAll(async () => {
    // The vault is off unless its master key is set, and both seals go through it.
    previousEncryptionKey = process.env['PROVIDER_CREDENTIAL_ENCRYPTION_KEY'];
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
    rootToken = rootBody.accessToken;
    rootUserId = rootBody.user.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (previousEncryptionKey === undefined) delete process.env['PROVIDER_CREDENTIAL_ENCRYPTION_KEY'];
    else process.env['PROVIDER_CREDENTIAL_ENCRYPTION_KEY'] = previousEncryptionKey;
  });

  beforeEach(() => {
    seams.finish.mockReset();
  });

  it('AC-1: answers 302 to the settings tab with the connected flag and the server id', async () => {
    const { project, serverRow, res } = await givenCallback();

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      `/${project.slug}/settings?tab=project&mcpOAuth=connected&mcpServer=${serverRow.serverId}`,
    );
  }, TEST_TIMEOUT_MS);

  it('AC-2: stores the session as connected', async () => {
    const { serverRow } = await givenCallback();

    expect((await oneSessionOf(serverRow.id)).status).toBe('connected');
  }, TEST_TIMEOUT_MS);

  it('AC-3: records the signed-in starting user as the session’s connector', async () => {
    const { serverRow } = await givenCallback();

    expect((await oneSessionOf(serverRow.id)).connectedById).toBe(rootUserId);
  }, TEST_TIMEOUT_MS);

  it('AC-4: stores the access token’s fingerprint as the vault computes it', async () => {
    const { serverRow } = await givenCallback();

    expect((await oneSessionOf(serverRow.id)).accessTokenFingerprint).toBe(credentials.fingerprint('at-1'));
  }, TEST_TIMEOUT_MS);

  it('AC-5: seals the access token so the stored column opens to it', async () => {
    const { serverRow } = await givenCallback();

    const stored = await oneSessionOf(serverRow.id);
    expect(stored.encryptedAccessToken).not.toBeNull();
    // The column is ciphertext: the token must not be readable from the row itself.
    expect(stored.encryptedAccessToken).not.toContain('at-1');
    expect(credentials.openSecret(stored.encryptedAccessToken as string)).toBe('at-1');
  }, TEST_TIMEOUT_MS);

  it('AC-6: expires the access token one hour after the entry’s savedAt', async () => {
    const { serverRow } = await givenCallback();

    const stored = await oneSessionOf(serverRow.id);
    expect(stored.accessTokenExpiresAt?.getTime()).toBe(Date.parse(SAVED_AT) + 3_600_000);
  }, TEST_TIMEOUT_MS);

  it('AC-7: seals the whole entry so the stored column opens to the entry the finish answered', async () => {
    const { serverRow } = await givenCallback();

    const stored = await oneSessionOf(serverRow.id);
    expect(stored.encryptedEntry).not.toBeNull();
    expect(JSON.parse(credentials.openSecret(stored.encryptedEntry as string) as string)).toEqual(ENTRY);
  }, TEST_TIMEOUT_MS);

  it('AC-8: finishes once with the stored pending, the callback and the client name', async () => {
    await givenCallback();

    expect(seams.finish).toHaveBeenCalledTimes(1);
    expect(finishInput().pending).toEqual(PENDING);
    expect(finishInput().callback).toEqual({ code: 'c', state: 's' });
    expect(finishInput().clientName).toBe('koda');
  }, TEST_TIMEOUT_MS);

  it('AC-10: writes one audit entry naming the connected server', async () => {
    const { project, serverRow } = await givenCallback();

    const entries = await db.auditEntry.findMany({
      where: { resourceType: 'project_mcp_server', resourceId: serverRow.id },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'project.mcp.connect',
      projectId: project.id,
      summary: `connected oauth for mcp server ${serverRow.serverId}`,
    });
  }, TEST_TIMEOUT_MS);

  it('AC-11: redeems the pending row, leaving none for its state', async () => {
    await givenCallback();

    expect(await db.projectMcpOAuthPending.count({ where: { state: PENDING.state } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it('AC-12: a second success on the same server leaves one session with the second token', async () => {
    const index = ++scenarios;
    const project = await createProject(index);
    const serverRow = await givenOAuthServer(project.id);
    const secondState = 's-second';

    await givenPending(serverRow.id, project.id, 's-first');
    seams.finish.mockResolvedValueOnce(ENTRY);
    await callback(`code=c1&state=s-first`).expect(302);

    await givenPending(serverRow.id, project.id, secondState);
    seams.finish.mockResolvedValueOnce({
      ...ENTRY,
      tokens: { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 },
    });
    await callback(`code=c2&state=${secondState}`).expect(302);

    const stored = await oneSessionOf(serverRow.id);
    expect(stored.accessTokenFingerprint).toBe(credentials.fingerprint('at-2'));
    expect(credentials.openSecret(stored.encryptedAccessToken as string)).toBe('at-2');
  }, TEST_TIMEOUT_MS);

  it('AC-13: an entry with no expires_in leaves the token expiry null', async () => {
    const { serverRow } = await givenCallback({
      ...ENTRY,
      tokens: { access_token: 'at-1', refresh_token: 'rt-1' },
    });

    expect((await oneSessionOf(serverRow.id)).accessTokenExpiresAt).toBeNull();
  }, TEST_TIMEOUT_MS);

  it('AC-14: an audit failure rolls the session upsert back', async () => {
    const index = ++scenarios;
    const project = await createProject(index);
    const serverRow = await givenOAuthServer(project.id);
    await givenPending(serverRow.id, project.id);
    seams.finish.mockResolvedValueOnce(ENTRY);

    const audit = app.get(AuditRecorder, { strict: false });
    const record = vi.spyOn(audit, 'record').mockRejectedValueOnce(new Error('audit store unavailable'));
    try {
      // The failure is the route's 500; the assertion below is about what the database kept.
      await callback(`code=c&state=${PENDING.state}`).expect(500);
      // The entry was attempted inside the session's transaction, and its rejection took the row with it.
      expect(record).toHaveBeenCalledTimes(1);
    } finally {
      // `mockRestore` drops the call history too, so the count is read before it.
      record.mockRestore();
    }

    expect(await sessionOf(serverRow.id)).toBeNull();
  }, TEST_TIMEOUT_MS);

  /**
   * Branch review B3 (US-010 AC-15): the vault can be switched off between Connect and the callback. The vault is
   * genuinely disabled here — the booted config, not a spy — so the refusal comes from the real `assertEnabled`
   * on the real secret store. It used to escape as a 503 the browser cannot act on; it is a refused sign-in.
   */
  it('B3: a callback reached with the vault disabled answers the refused redirect, not a 503', async () => {
    const index = ++scenarios;
    const project = await createProject(index);
    const serverRow = await givenOAuthServer(project.id);
    await givenPending(serverRow.id, project.id);
    seams.finish.mockResolvedValueOnce(ENTRY);

    const config = app.get<IProviderCredentialsConfig>(PROVIDER_CREDENTIALS_CFG);
    const savedKey = config.encryptionKey;
    config.encryptionKey = undefined;
    let res: request.Response;
    try {
      expect(credentials.isEnabled()).toBe(false);
      res = await callback(`code=c&state=${PENDING.state}`);
    } finally {
      config.encryptionKey = savedKey;
    }

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      `/${project.slug}/settings?tab=project&mcpOAuth=failed&mcpOAuthError=refused&mcpServer=${serverRow.serverId}`,
    );
    // The pending row was consumed and nothing was written: no code exchange, no session.
    expect(seams.finish).not.toHaveBeenCalled();
    expect(await sessionOf(serverRow.id)).toBeNull();
    expect(await db.projectMcpOAuthPending.count({ where: { state: PENDING.state } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  /**
   * Branch review B4: the callback redeems its pending row, exchanges the code (seconds) and only then locks the
   * server row and upserts. A Disconnect completing inside that window used to be undone by the upsert. The
   * Disconnect now advances the server's sign-in generation in the transaction that deletes the session, and the
   * callback compares the generation it began under before it writes — so the paused callback answers `refused`
   * and the server stays disconnected.
   */
  it('B4: a callback paused in its code exchange stores nothing after a Disconnect completes', async () => {
    const index = ++scenarios;
    const project = await createProject(index);
    const serverRow = await givenOAuthServer(project.id);
    await givenPending(serverRow.id, project.id);
    // A connected session, so the Disconnect has one to delete and to audit.
    await db.projectMcpOAuthSession.create({ data: { serverRowId: serverRow.id, status: 'connected' } });

    let releaseExchange!: () => void;
    const exchangeHeld = new Promise<void>((resolve) => { releaseExchange = resolve; });
    let exchangeEntered!: () => void;
    const entered = new Promise<void>((resolve) => { exchangeEntered = resolve; });
    seams.finish.mockImplementationOnce(async () => {
      exchangeEntered();
      await exchangeHeld;
      return ENTRY;
    });

    const pausedCallback = callback(`code=c&state=${PENDING.state}`).then((res) => res);
    await entered;
    await request(server()).delete(`/api/projects/${project.slug}/mcp-servers/${serverRow.serverId}/oauth`)
      .set(auth()).expect(204);
    releaseExchange();
    const res = await pausedCallback;

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      `/${project.slug}/settings?tab=project&mcpOAuth=failed&mcpOAuthError=refused&mcpServer=${serverRow.serverId}`,
    );
    expect(await sessionOf(serverRow.id)).toBeNull();
    // The Disconnect advanced the generation, which is the fence the paused callback compared against.
    const stored = await db.projectMcpServer.findUniqueOrThrow({ where: { id: serverRow.id } });
    expect(stored.oauthGeneration).toBe(1);
  }, TEST_TIMEOUT_MS);
});
