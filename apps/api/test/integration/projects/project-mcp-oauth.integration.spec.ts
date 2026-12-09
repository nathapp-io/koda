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
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { ProviderCredentialsService } from '../../../src/fleet/provider-credentials/provider-credentials.service';
import { MCP_OAUTH_PENDING_TTL_MS } from '../../../src/projects/mcp/oauth/mcp-oauth.constants';
import { resetDb } from '../../helpers/reset-db';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

/** The stubbed nax-agent begin seam: no authorization server is reached by this file. */
const seams = vi.hoisted(() => ({ begin: vi.fn() }));

vi.mock('@nathapp/nax-agent/mcp', () => ({ beginMcpOAuthSignIn: seams.begin }));

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const TEST_TIMEOUT_MS = 30_000;
const WEB_PUBLIC_URL = 'https://app.koda.test';
const AUTHORIZATION_URL = 'https://auth.example.com/authorize?x=1';
const SERVER_URL = 'https://mcp.example.com/mcp';
/** A vault master key for this suite's boot: 64 hex characters, the shape `LocalSecretStore` requires. */
const MASTER_KEY = 'abcdef0123456789'.repeat(4);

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

  it('AC-10: connect by a member without project.mcp.connect answers 403, and begins nothing', async () => {
    const project = await createProject('mcp-oauth-forbidden', 'MOF');
    const row = await givenOAuthServer(project.id);
    await joinProject('mcp-oauth-forbidden');

    await connect('mcp-oauth-forbidden', 'docs', 'member').expect(403);

    expect(seams.begin).not.toHaveBeenCalled();
    expect(await pendings(row.id)).toHaveLength(0);
  }, TEST_TIMEOUT_MS);
});
