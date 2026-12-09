import type { NathApplication } from '@nathapp/nestjs-app';
import { McpAuthRequiredError } from '@nathapp/nax-agent/mcp';
import { assertAuditCoverage, openAuditScope, UnauditedWriteError } from '../../../src/action-context/audit-coverage';
import { InstanceSecurityService } from '../../../src/auth/two-factor/instance-security.service';
import { ProviderCredentialsService } from '../../../src/fleet/provider-credentials/provider-credentials.service';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaProjectMcpRepository } from '../../../src/projects/mcp/prisma-project-mcp.repository';
import { ProjectMcpService } from '../../../src/projects/mcp/project-mcp.service';
import { PrismaProjectMcpOAuthRepository } from '../../../src/projects/mcp/oauth/prisma-project-mcp-oauth.repository';
import { canRunDbTests } from '../../helpers/test-environment';
import { bootHttpApp } from '../../helpers/http-app';
import { fixtureDb, expectGuardActive, withTestActor } from '../../helpers/action-context';
import { resetDb } from '../../helpers/reset-db';

const seams = vi.hoisted(() => ({ refresh: vi.fn(), mint: vi.fn() }));
vi.mock('@nathapp/nax-agent/mcp', async (original) => ({
  ...await original<typeof import('@nathapp/nax-agent/mcp')>(),
  refreshMcpOAuthSession: seams.refresh,
  mintMcpClientCredentialsToken: seams.mint,
}));
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const NOW = new Date('2027-01-01T00:00:00Z');
const clock = () => NOW;
const URL = 'https://mcp.example.com/mcp';
const ENTRY = { url: URL, savedAt: NOW.toISOString(), tokens: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 60 } };
const NEXT = { ...ENTRY, tokens: { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 } };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

describeIntegration('ProjectMcpOAuthTokens (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let repo: PrismaProjectMcpOAuthRepository;
  let credentials: ProviderCredentialsService;
  let tokens: import('../../../src/projects/mcp/oauth/project-mcp-oauth-tokens').ProjectMcpOAuthTokens;
  let otherTokens: typeof tokens;
  let projectId: string;
  let count = 0;

  beforeAll(async () => {
    vi.stubEnv('PROVIDER_CREDENTIAL_ENCRYPTION_KEY', 'abcdef0123456789'.repeat(4));
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, listen: false });
    db = fixtureDb(app);
    await expectGuardActive(app);
    repo = app.get(PrismaProjectMcpOAuthRepository);
    credentials = app.get(ProviderCredentialsService);
    const { ProjectMcpOAuthTokens } = await import('../../../src/projects/mcp/oauth/project-mcp-oauth-tokens');
    tokens = app.get(ProjectMcpOAuthTokens);
    // Two service instances: no shared process-local token cache can supply the serialization.
    otherTokens = new ProjectMcpOAuthTokens(app.get(PrismaProjectMcpRepository), repo, app.get(InstanceSecurityService), credentials);
    projectId = (await db.project.create({ data: { name: 'refresh', slug: 'refresh', key: 'RFR' } })).id;
  }, 60_000);
  beforeEach(() => {
    seams.refresh.mockReset().mockResolvedValue(NEXT);
    seams.mint.mockReset().mockResolvedValue({ accessToken: 'cc-1', expiresAt: new Date(NOW.getTime() + 3_600_000) });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  const givenSession = async () => {
    const serverId = `docs-${++count}`;
    const server = await db.projectMcpServer.create({ data: { projectId, serverId, url: URL, authKind: 'oauth', oauthGrant: 'authorization_code' } });
    await db.projectMcpOAuthSession.create({ data: {
      serverRowId: server.id, status: 'connected', encryptedEntry: credentials.sealSecret(JSON.stringify(ENTRY)).encryptedKey,
      encryptedAccessToken: credentials.sealSecret('at-1').encryptedKey, accessTokenFingerprint: credentials.fingerprint('at-1'),
      accessTokenExpiresAt: new Date(NOW.getTime() + 60_000),
    } });
    return server;
  };
  const asRunner = <T>(fn: () => Promise<T>) => withTestActor({ type: 'RUNNER', id: 'runner-refresh' }, fn);

  /**
   * One `client_credentials` server and its issued vault key `mcp-<serverId>`. `session` seeds the stored
   * sign-in when the case needs one; a case that omits it exercises the first mint, which creates the row.
   */
  const givenClientCredentialsServer = async (session: Record<string, unknown> | null = null) => {
    const serverId = `svc-${++count}`;
    const server = await db.projectMcpServer.create({ data: {
      projectId, serverId, url: URL, authKind: 'oauth', oauthGrant: 'client_credentials',
      oauthClientId: 'service-account', oauthScope: 'mcp.read', oauthIssuer: 'https://issuer.example.com',
    } });
    const sealed = credentials.sealSecret('vault-client-secret');
    await db.providerCredential.create({ data: {
      scope: 'PROJECT', scopeKey: `project:${projectId}`, projectId, providerId: `mcp-${serverId}`,
      name: serverId, encryptedKey: sealed.encryptedKey, last4: 'cret', fingerprint: sealed.fingerprint,
      createdById: 'fixture', updatedById: 'fixture',
    } });
    if (session !== null) {
      await db.projectMcpOAuthSession.create({ data: { serverRowId: server.id, status: 'sign_in_required', ...session } });
    }
    return server;
  };

  it('AC-11: concurrent refreshes across service instances use the session row lock exactly once', async () => {
    const server = await givenSession();
    const enteredRefresh = deferred();
    const bothLocksEntered = deferred();
    const release = deferred();
    let lockCalls = 0;
    const lock = repo.lockSession.bind(repo);
    vi.spyOn(repo, 'lockSession').mockImplementation((id, cb) => {
      if (++lockCalls === 2) bothLocksEntered.resolve();
      return lock(id, cb);
    });
    seams.refresh.mockImplementation(async () => { enteredRefresh.resolve(); await release.promise; return NEXT; });
    const pending = Promise.all([
      asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock)),
      asRunner(() => otherTokens.ensureFresh(projectId, server.serverId, undefined, clock)),
    ]);
    try {
      await Promise.race([
        Promise.all([enteredRefresh.promise, bothLocksEntered.promise]),
        pending.then(() => { throw new Error('refreshes settled before both lock attempts entered'); }),
      ]);
      expect(seams.refresh).toHaveBeenCalledTimes(1);
    } finally { release.resolve(); }
    await pending;
    expect(lockCalls).toBe(2);
    expect(seams.refresh).toHaveBeenCalledTimes(1);
    const session = await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: server.id } });
    expect(session.accessTokenFingerprint).toBe(credentials.fingerprint('at-2'));
    expect(credentials.openSecret(session.encryptedAccessToken ?? '')).toBe('at-2');
  }, 30_000);

  it('AC-13: refresh writes are bookkeeping under real audit coverage in throw mode', async () => {
    const server = await givenSession();
    // Sentinel: the same guarded repository write without bookkeeping must fail coverage.
    await expect(openAuditScope('runner.oauth-refresh', async (scope) => {
      await asRunner(() => repo.upsertSession(server.id, { lastError: 'sentinel' }));
      assertAuditCoverage(scope, 'throw');
    })).rejects.toBeInstanceOf(UnauditedWriteError);
    await expect(openAuditScope('runner.oauth-refresh', async (scope) => {
      await asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock));
      assertAuditCoverage(scope, 'throw');
      expect(scope.writes).toEqual([]);
    })).resolves.toBeUndefined();
    expect(seams.refresh).toHaveBeenCalledTimes(1);
    expect(await repo.findSession(server.id)).toMatchObject({ status: 'connected', lastError: null, accessTokenFingerprint: credentials.fingerprint('at-2'), lastAttemptAt: NOW });
  }, 30_000);

  it('persists refresh refusal under the same bookkeeping boundary', async () => {
    const server = await givenSession();
    seams.refresh.mockRejectedValue(new McpAuthRequiredError('needs sign-in', { stage: 'mcp' }));
    await openAuditScope('runner.oauth-refresh', async (scope) => {
      await asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock));
      assertAuditCoverage(scope, 'throw');
    });
    expect(await repo.findSession(server.id)).toMatchObject({ status: 'sign_in_required', lastError: 'refresh_refused', encryptedEntry: null, encryptedAccessToken: null, lastAttemptAt: NOW });
  }, 30_000);

  it('AC-13: a mint writes inside the bookkeeping boundary and passes audit coverage in throw mode', async () => {
    // No session row: the first mint creates it, stamps the attempt and stores the token — three writes.
    const server = await givenClientCredentialsServer();
    await expect(openAuditScope('runner.oauth-mint', async (scope) => {
      await asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock));
      assertAuditCoverage(scope, 'throw');
      expect(scope.writes).toEqual([]);
    })).resolves.toBeUndefined();
    expect(seams.mint).toHaveBeenCalledTimes(1);
    const session = await repo.findSession(server.id);
    expect(session).toMatchObject({
      status: 'connected', lastError: null, accessTokenFingerprint: credentials.fingerprint('cc-1'), lastAttemptAt: NOW,
    });
    expect(credentials.openSecret(session?.encryptedAccessToken ?? '')).toBe('cc-1');
  }, 30_000);

  it('AC-1: the tokenless row insert never touches a session that already exists', async () => {
    const server = await givenClientCredentialsServer({
      status: 'connected', encryptedAccessToken: credentials.sealSecret('cc-1').encryptedKey,
      accessTokenFingerprint: credentials.fingerprint('cc-1'), accessTokenExpiresAt: new Date(NOW.getTime() + 3_600_000),
      lastAttemptAt: NOW,
    });
    expect(await asRunner(() => repo.createSessionIfAbsent(server.id))).toBe(false);
    const session = await repo.findSession(server.id);
    expect(session).toMatchObject({
      status: 'connected', accessTokenFingerprint: credentials.fingerprint('cc-1'), lastAttemptAt: NOW,
    });
    expect(credentials.openSecret(session?.encryptedAccessToken ?? '')).toBe('cc-1');
  }, 30_000);

  it('AC-1: two concurrent first mints end with one connected session holding the minted token', async () => {
    // No session row at all: both callers create it, one mints, and both must leave a connected session.
    const server = await givenClientCredentialsServer();
    const enteredMint = deferred();
    const bothLocksEntered = deferred();
    const release = deferred();
    let lockCalls = 0;
    const lock = repo.lockSession.bind(repo);
    vi.spyOn(repo, 'lockSession').mockImplementation((id, cb) => {
      if (++lockCalls === 2) bothLocksEntered.resolve();
      return lock(id, cb);
    });
    seams.mint.mockImplementation(async () => { enteredMint.resolve(); await release.promise; return { accessToken: 'cc-1', expiresAt: new Date(NOW.getTime() + 3_600_000) }; });
    const pending = Promise.all([
      asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock)),
      asRunner(() => otherTokens.ensureFresh(projectId, server.serverId, undefined, clock)),
    ]);
    try {
      await Promise.race([
        Promise.all([enteredMint.promise, bothLocksEntered.promise]),
        pending.then(() => { throw new Error('first mints settled before both lock attempts entered'); }),
      ]);
      expect(seams.mint).toHaveBeenCalledTimes(1);
    } finally { release.resolve(); }
    await pending;
    expect(lockCalls).toBe(2);
    expect(seams.mint).toHaveBeenCalledTimes(1);
    const session = await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: server.id } });
    expect(session.status).toBe('connected');
    expect(session.accessTokenFingerprint).toBe(credentials.fingerprint('cc-1'));
    expect(credentials.openSecret(session.encryptedAccessToken ?? '')).toBe('cc-1');
  }, 30_000);

  it('AC-15: a PATCH that changed oauthIssuer while the mint waited keeps the session sign_in_required', async () => {
    const server = await givenClientCredentialsServer({ lastAttemptAt: new Date(NOW.getTime() - 60_000) });
    const mcp = app.get(ProjectMcpService);
    const lock = repo.lockSession.bind(repo);
    let patched = false;
    // The settings write lands after ensureFresh read the server and before it took the session row.
    vi.spyOn(repo, 'lockSession').mockImplementation(async (id, cb) => {
      if (!patched) {
        patched = true;
        await withTestActor({ type: 'SYSTEM', id: 'seed' }, () =>
          mcp.update(projectId, server.serverId, { oauthIssuer: 'https://other.example.com' }));
      }
      return lock(id, cb);
    });
    await asRunner(() => tokens.ensureFresh(projectId, server.serverId, undefined, clock));
    expect(patched).toBe(true);
    expect(seams.mint).not.toHaveBeenCalled();
    expect(await repo.findSession(server.id)).toMatchObject({
      status: 'sign_in_required', lastError: 'endpoint_changed', lastAttemptAt: new Date(NOW.getTime() - 60_000),
    });
  }, 30_000);
});
