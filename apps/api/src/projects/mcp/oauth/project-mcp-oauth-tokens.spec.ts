import { createMock } from '@golevelup/ts-vitest';
import { McpAuthRequiredError } from '@nathapp/nax-agent/mcp';
import type { InstanceSecurityService } from '../../../auth/two-factor/instance-security.service';
import type { ProviderCredentialsService } from '../../../fleet/provider-credentials/provider-credentials.service';
import { LocalSecretStore, fingerprintOf } from '../../../fleet/provider-credentials/secret-store';
import type { ProviderCredential } from '../../../fleet/provider-credentials/provider-credential.domain';
import type { IProjectMcpOAuthRepository, IProjectMcpServerRepository, ProjectMcpOAuthSession, ProjectMcpServer } from '../project-mcp.domain';
import { MCP_OAUTH_REQUEST_DEADLINE_MS } from './mcp-oauth.constants';

const seams = vi.hoisted(() => ({ refresh: vi.fn(), mint: vi.fn(), createFetch: vi.fn(), fetch: vi.fn() }));
vi.mock('@nathapp/nax-agent/mcp', async (original) => ({
  ...await original<typeof import('@nathapp/nax-agent/mcp')>(),
  refreshMcpOAuthSession: seams.refresh,
  mintMcpClientCredentialsToken: seams.mint,
}));
vi.mock('./mcp-oauth-fetch', () => ({ createMcpOAuthFetch: seams.createFetch }));

const NOW = new Date('2027-01-01T00:00:00Z');
const KEY = 'abcdef0123456789'.repeat(4);
const URL = 'https://mcp.example.com/mcp';
const ENTRY = { url: URL, savedAt: NOW.toISOString(), tokens: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 60 } };
const NEXT = { ...ENTRY, tokens: { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 } };
const store = new LocalSecretStore({ encryptionKey: KEY });
const seal = (s: string) => store.seal(s).encryptedKey;
const clock = () => NOW;

describe('ProjectMcpOAuthTokens.ensureFresh', () => {
  let service: import('./project-mcp-oauth-tokens').ProjectMcpOAuthTokens;
  let session: ProjectMcpOAuthSession;
  let servers: ReturnType<typeof createMock<IProjectMcpServerRepository>>;
  let oauth: ReturnType<typeof createMock<IProjectMcpOAuthRepository>>;
  let security: ReturnType<typeof createMock<InstanceSecurityService>>;
  let credentials: ReturnType<typeof createMock<ProviderCredentialsService>>;
  let server: ProjectMcpServer;

  beforeEach(async () => {
    seams.refresh.mockReset().mockResolvedValue(NEXT);
    seams.mint.mockReset().mockResolvedValue({ accessToken: 'cc-1', expiresAt: new Date(NOW.getTime() + 3_600_000) });
    seams.createFetch.mockReset().mockReturnValue(seams.fetch);
    servers = createMock<IProjectMcpServerRepository>();
    oauth = createMock<IProjectMcpOAuthRepository>();
    security = createMock<InstanceSecurityService>();
    credentials = createMock<ProviderCredentialsService>();
    credentials.openSecret.mockImplementation((s) => { try { return store.open(s); } catch { return null; } });
    credentials.sealSecret.mockImplementation((s) => store.seal(s));
    credentials.resolve.mockResolvedValue(null);
    security.mcpPrivateHosts.mockResolvedValue(['mcp.lan']);
    server = {
      id: 'row', projectId: 'project', serverId: 'docs', url: URL, authKind: 'oauth',
      oauthGrant: 'authorization_code', oauthClientId: 'client', oauthScope: 'read', oauthIssuer: 'https://issuer.example.com',
      endpointChangedAt: null,
    } as ProjectMcpServer;
    session = {
      id: 'session', serverRowId: 'row', status: 'connected', encryptedEntry: seal(JSON.stringify(ENTRY)),
      encryptedAccessToken: seal('at-1'), accessTokenFingerprint: fingerprintOf('at-1', KEY),
      accessTokenExpiresAt: new Date(NOW.getTime() + 60_000), lastError: null, lastAttemptAt: null,
      lastRefreshAt: null, connectedById: 'user', connectedAt: NOW, createdAt: NOW, updatedAt: NOW,
    };
    servers.findByServerId.mockResolvedValue(server);
    servers.findByRowId.mockImplementation(async () => server);
    oauth.findSession.mockImplementation(async () => session);
    oauth.lockSession.mockImplementation(async (_id, run) => run(session));
    oauth.upsertSession.mockImplementation(async (_id, write) => { Object.assign(session, write); return session; });
    const { ProjectMcpOAuthTokens } = await import('./project-mcp-oauth-tokens');
    service = new ProjectMcpOAuthTokens(servers, oauth, security, credentials);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const fresh = () => { session.accessTokenExpiresAt = new Date(NOW.getTime() + 600_000); };
  const run = (refused?: string) => service.ensureFresh('project', 'docs', refused, clock);

  it('AC-1: reuses a token expiring in ten minutes without refresh', async () => {
    fresh(); await run();
    expect(seams.refresh).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('AC-2: refreshes a token expiring in sixty seconds with the opened entry and koda client', async () => {
    await run();
    expect(seams.refresh).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ entry: ENTRY, serverUrl: URL, clientName: 'koda', now: clock }));
    expect(seams.refresh.mock.calls[0][0].oauth).toEqual({ grant: 'authorization_code', clientId: 'client', scope: 'read' });
  });
  it('AC-3: passes the fetch built for this instance private hosts', async () => {
    await run();
    expect(seams.createFetch).toHaveBeenCalledExactlyOnceWith(['mcp.lan']);
    expect(seams.refresh.mock.calls[0][0].fetch).toBe(seams.fetch);
  });
  it('AC-4: forces a refused fresh fingerprint after sixty seconds', async () => {
    fresh(); session.lastAttemptAt = new Date(NOW.getTime() - 60_000);
    await run(fingerprintOf('at-1', KEY));
    expect(seams.refresh).toHaveBeenCalledTimes(1);
  });
  it('AC-5: throttles a refused fresh fingerprint after ten seconds', async () => {
    fresh(); session.lastAttemptAt = new Date(NOW.getTime() - 10_000);
    await run(fingerprintOf('at-1', KEY));
    expect(seams.refresh).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('AC-6: stores the rotated fingerprint and connected status and clears the error', async () => {
    session.lastError = 'old'; await run();
    expect(session).toMatchObject({ accessTokenFingerprint: fingerprintOf('at-2', KEY), status: 'connected', lastError: null });
    expect(store.open(session.encryptedEntry ?? '')).toBe(JSON.stringify(NEXT));
    expect(session.lastRefreshAt).toEqual(NOW);
    expect(session.accessTokenExpiresAt).toEqual(new Date(NOW.getTime() + 3_600_000));
  });
  it('AC-7: seals the rotated access token using the vault', async () => {
    await run();
    expect(store.open(session.encryptedAccessToken ?? '')).toBe('at-2');
    expect(session.encryptedAccessToken).not.toContain('at-2');
  });
  it('AC-8: clears tokens and marks refresh_refused on a rejection before deadline', async () => {
    seams.refresh.mockRejectedValue(new McpAuthRequiredError('needs sign-in', { stage: 'mcp' }));
    await run();
    expect(session).toMatchObject({ status: 'sign_in_required', lastError: 'refresh_refused', encryptedEntry: null, encryptedAccessToken: null, accessTokenFingerprint: null, accessTokenExpiresAt: null });
    expect(session.lastAttemptAt).toEqual(NOW);
  });
  it('AC-9: preserves the prior session on deadline and still records the attempt', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      setTimeout(() => controller.abort(), ms); return controller.signal;
    });
    seams.refresh.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new McpAuthRequiredError('needs sign-in', { stage: 'mcp' })), { once: true });
    }));
    const prior = { ...session };
    const pending = run();
    await vi.advanceTimersByTimeAsync(MCP_OAUTH_REQUEST_DEADLINE_MS);
    await pending;
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(session).toEqual({ ...prior, lastAttemptAt: NOW });
  });
  it('AC-10: stamps every refresh attempt with the injected clock', async () => {
    await run(); expect(session.lastAttemptAt).toEqual(NOW);
  });
  it('AC-12: never refreshes a sign_in_required session', async () => {
    session.status = 'sign_in_required'; await run();
    expect(seams.refresh).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('AC-14: catches a TypeError from refresh without crashing sync', async () => {
    seams.refresh.mockRejectedValue(new TypeError('network'));
    await expect(run()).resolves.toBeUndefined();
    expect(seams.refresh).toHaveBeenCalledTimes(1);
    expect(session.lastError).toBe('refresh_refused');
  });
  it('AC-15: marks an unopenable entry unreadable', async () => {
    session.encryptedEntry = 'broken'; await run();
    expect(session).toMatchObject({ status: 'sign_in_required', lastError: 'unreadable' });
    expect(seams.refresh).not.toHaveBeenCalled();
  });
  it('AC-15: detects an unreadable entry even when the access token is still fresh', async () => {
    fresh(); session.encryptedEntry = 'broken'; await run();
    expect(session).toMatchObject({ status: 'sign_in_required', lastError: 'unreadable' });
    expect(seams.refresh).not.toHaveBeenCalled();
  });
  it('marks an unopenable fresh access token unreadable rather than reusing it', async () => {
    fresh(); session.encryptedAccessToken = 'broken'; await run();
    expect(session).toMatchObject({ status: 'sign_in_required', lastError: 'unreadable' });
  });
  it('rechecks the session under the lock and reuses the preceding refresh', async () => {
    oauth.lockSession.mockImplementation(async (_id, cb) => { fresh(); session.accessTokenFingerprint = 'new'; return cb(session); });
    await run(); expect(seams.refresh).not.toHaveBeenCalled();
  });
  it('writes nothing when the endpoint marker changed while waiting for the lock', async () => {
    servers.findByRowId.mockResolvedValue({ ...server, endpointChangedAt: NOW });
    await run();
    expect(oauth.upsertSession).not.toHaveBeenCalled(); expect(seams.refresh).not.toHaveBeenCalled();
  });
  it('reuses a token with no expiry or a different refused fingerprint', async () => {
    session.accessTokenExpiresAt = null; await run('different');
    expect(seams.refresh).not.toHaveBeenCalled();
  });
  it('allows a forced refresh at the exact attempt interval boundary', async () => {
    fresh(); session.lastAttemptAt = new Date(NOW.getTime() - 30_000);
    await run(fingerprintOf('at-1', KEY)); expect(seams.refresh).toHaveBeenCalledTimes(1);
  });
  it('does not throttle an expiring token even after a recent attempt', async () => {
    session.lastAttemptAt = NOW; await run(); expect(seams.refresh).toHaveBeenCalledTimes(1);
  });
  it('does nothing for missing, static or client_credentials servers without a vault key, or absent sessions', async () => {
    servers.findByServerId.mockResolvedValueOnce(null); await run();
    server.authKind = 'static'; await run();
    server.authKind = 'oauth'; server.oauthGrant = 'client_credentials'; await run();
    server.oauthGrant = 'authorization_code'; oauth.findSession.mockResolvedValueOnce(null); await run();
    expect(seams.refresh).not.toHaveBeenCalled();
    expect(seams.mint).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('catches repository failures without throwing', async () => {
    servers.findByServerId.mockRejectedValue(new Error('database unavailable'));
    await expect(run()).resolves.toBeUndefined();
  });
});

/* ---------------------------------------------------------------------------------------------------------
 * thread-mcp US-013 — client_credentials minting.
 *
 * The vault key `mcp-<serverId>` is the client secret: no human signs in, so the story is the mint under the
 * same lock and throttle the refresh uses, its persistence and its two failure shapes.
 * ------------------------------------------------------------------------------------------------------ */

const VAULT_KEY = 'vault-client-secret';
const CC_EXPIRES = new Date(NOW.getTime() + 3_600_000);
const refusal = () => new McpAuthRequiredError('needs sign-in: client credentials were refused', { stage: 'mcp' });

describe('ProjectMcpOAuthTokens.ensureFresh (client_credentials)', () => {
  let service: import('./project-mcp-oauth-tokens').ProjectMcpOAuthTokens;
  let session: ProjectMcpOAuthSession | null;
  let servers: ReturnType<typeof createMock<IProjectMcpServerRepository>>;
  let oauth: ReturnType<typeof createMock<IProjectMcpOAuthRepository>>;
  let security: ReturnType<typeof createMock<InstanceSecurityService>>;
  let credentials: ReturnType<typeof createMock<ProviderCredentialsService>>;
  let server: ProjectMcpServer;

  const row = (over: Partial<ProjectMcpOAuthSession> = {}): ProjectMcpOAuthSession => ({
    id: 'session', serverRowId: 'row', status: 'sign_in_required', encryptedEntry: null,
    encryptedAccessToken: null, accessTokenFingerprint: null, accessTokenExpiresAt: null, lastError: null,
    connectedById: null, connectedAt: null, lastRefreshAt: null, lastAttemptAt: null,
    createdAt: NOW, updatedAt: NOW, ...over,
  });

  beforeEach(async () => {
    seams.refresh.mockReset().mockResolvedValue(NEXT);
    seams.mint.mockReset().mockResolvedValue({ accessToken: 'cc-1', expiresAt: CC_EXPIRES });
    seams.createFetch.mockReset().mockReturnValue(seams.fetch);
    servers = createMock<IProjectMcpServerRepository>();
    oauth = createMock<IProjectMcpOAuthRepository>();
    security = createMock<InstanceSecurityService>();
    credentials = createMock<ProviderCredentialsService>();
    credentials.openSecret.mockImplementation((s) => { try { return store.open(s); } catch { return null; } });
    credentials.sealSecret.mockImplementation((s) => store.seal(s));
    credentials.resolve.mockResolvedValue({ providerId: 'mcp-docs' } as ProviderCredential);
    credentials.issueKey.mockReturnValue(VAULT_KEY);
    security.mcpPrivateHosts.mockResolvedValue(['mcp.lan']);
    server = {
      id: 'row', projectId: 'project', serverId: 'docs', url: URL, authKind: 'oauth',
      oauthGrant: 'client_credentials', oauthClientId: 'service-account', oauthScope: 'mcp.read',
      oauthIssuer: 'https://issuer.example.com', endpointChangedAt: null,
    } as ProjectMcpServer;
    servers.findByServerId.mockResolvedValue(server);
    servers.findByRowId.mockImplementation(async () => server);
    // The mocks keep one row object per test, so `lockSession` hands back what `upsertSession` wrote.
    session = null;
    oauth.findSession.mockImplementation(async () => session);
    oauth.createSessionIfAbsent.mockImplementation(async () => {
      if (session !== null) return false;
      session = row();
      return true;
    });
    oauth.lockSession.mockImplementation(async (_id, run) => run(session));
    oauth.upsertSession.mockImplementation(async (_id, write) => { session = { ...(session ?? row()), ...write }; return session; });
    const { ProjectMcpOAuthTokens } = await import('./project-mcp-oauth-tokens');
    service = new ProjectMcpOAuthTokens(servers, oauth, security, credentials);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const givenSession = (over: Partial<ProjectMcpOAuthSession> = {}): ProjectMcpOAuthSession => (session = row(over));
  const storedToken = (over: Partial<ProjectMcpOAuthSession> = {}) => givenSession({
    status: 'connected', encryptedAccessToken: seal('cc-0'), accessTokenFingerprint: fingerprintOf('cc-0', KEY),
    accessTokenExpiresAt: new Date(NOW.getTime() - 1_000), ...over,
  });
  const run = (refused?: string) => service.ensureFresh('project', 'docs', refused, clock);

  it('AC-1: mints once for a server with no session, with the vault key as the client secret', async () => {
    await run();
    expect(seams.mint).toHaveBeenCalledExactlyOnceWith({
      clientId: 'service-account', clientSecret: VAULT_KEY, issuer: 'https://issuer.example.com',
      scope: 'mcp.read', serverUrl: URL, fetch: seams.fetch, signal: expect.any(AbortSignal), now: clock,
    });
    expect(credentials.resolve).toHaveBeenCalledExactlyOnceWith({ projectId: 'project', repoId: null, providerId: 'mcp-docs' });
    expect(credentials.issueKey).toHaveBeenCalledTimes(1);
  });
  it('AC-1: omits the scope when the server configures none', async () => {
    server.oauthScope = null;
    await run();
    expect(seams.mint.mock.calls[0][0]).not.toHaveProperty('scope');
  });
  it('AC-2: passes the fetch built for this instance private hosts', async () => {
    await run();
    expect(seams.createFetch).toHaveBeenCalledExactlyOnceWith(['mcp.lan']);
    expect(seams.mint.mock.calls[0][0].fetch).toBe(seams.fetch);
  });
  it('AC-3: stores the minted fingerprint, expiry and connected status without a connecting user', async () => {
    await run();
    expect(session).toMatchObject({
      accessTokenFingerprint: fingerprintOf('cc-1', KEY), accessTokenExpiresAt: CC_EXPIRES,
      status: 'connected', connectedById: null,
    });
    expect(session?.lastRefreshAt).toEqual(NOW);
    expect(session?.lastError).toBeNull();
  });
  it('AC-4: seals the minted access token with the vault', async () => {
    await run();
    expect(store.open(session?.encryptedAccessToken ?? '')).toBe('cc-1');
    expect(session?.encryptedAccessToken).not.toContain('cc-1');
  });
  it('AC-5: reuses a minted token that expires in ten minutes', async () => {
    storedToken({ accessTokenExpiresAt: new Date(NOW.getTime() + 600_000) });
    await run();
    expect(credentials.resolve).toHaveBeenCalledTimes(1);
    expect(seams.mint).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('AC-6: mints nothing when the vault holds no key for mcp-<serverId>', async () => {
    credentials.resolve.mockResolvedValue(null);
    await run();
    expect(credentials.resolve).toHaveBeenCalledExactlyOnceWith({ projectId: 'project', repoId: null, providerId: 'mcp-docs' });
    expect(seams.mint).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('AC-6: mints nothing when the vault key cannot be opened', async () => {
    credentials.issueKey.mockReturnValue(null);
    await run();
    expect(seams.mint).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('AC-7: marks the session client_credentials_refused and clears the token on a refusal', async () => {
    storedToken();
    seams.mint.mockRejectedValue(refusal());
    await run();
    expect(session).toMatchObject({ status: 'sign_in_required', lastError: 'client_credentials_refused', encryptedAccessToken: null });
    expect(session?.accessTokenFingerprint).toBeNull();
    expect(session?.accessTokenExpiresAt).toBeNull();
  });
  it('AC-8: leaves status and token as they were when our own deadline fired', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      setTimeout(() => controller.abort(), ms); return controller.signal;
    });
    const prior = storedToken();
    const token = prior.encryptedAccessToken;
    seams.mint.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(refusal()), { once: true });
    }));
    const pending = run();
    await vi.advanceTimersByTimeAsync(MCP_OAUTH_REQUEST_DEADLINE_MS);
    await pending;
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(session).toMatchObject({ status: 'connected', encryptedAccessToken: token, lastAttemptAt: NOW });
  });
  it('AC-9: throttles a sign_in_required retry ten seconds after the attempt', async () => {
    givenSession({ lastError: 'client_credentials_refused', lastAttemptAt: new Date(NOW.getTime() - 10_000) });
    await run();
    expect(credentials.resolve).toHaveBeenCalledTimes(1);
    expect(seams.mint).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('AC-10: retries a sign_in_required mint sixty seconds after the attempt', async () => {
    givenSession({ lastError: 'client_credentials_refused', lastAttemptAt: new Date(NOW.getTime() - 60_000) });
    await run();
    expect(seams.mint).toHaveBeenCalledTimes(1);
  });
  it('AC-11: a successful mint turns sign_in_required into connected and clears the error', async () => {
    givenSession({ lastError: 'client_credentials_refused', lastAttemptAt: new Date(NOW.getTime() - 60_000) });
    await run();
    expect(session).toMatchObject({ status: 'connected', lastError: null });
  });
  it('AC-12: stamps the attempt with the injected clock', async () => {
    await run();
    expect(session?.lastAttemptAt).toEqual(NOW);
  });
  it('AC-12: stamps a refused attempt with the injected clock too', async () => {
    storedToken();
    seams.mint.mockRejectedValue(refusal());
    await run();
    expect(session?.lastAttemptAt).toEqual(NOW);
  });
  it('AC-14: a static server mints and refreshes nothing', async () => {
    server.authKind = 'static';
    await run();
    expect(credentials.resolve).not.toHaveBeenCalled();
    expect(seams.mint).not.toHaveBeenCalled();
    expect(seams.refresh).not.toHaveBeenCalled();
  });
  it('creates the tokenless row to lock before a first mint, without updating an existing one', async () => {
    await run();
    expect(oauth.createSessionIfAbsent).toHaveBeenCalledExactlyOnceWith('row');
    const forcedSignIn = oauth.upsertSession.mock.calls
      .filter(([, write]) => (write as { status?: string }).status === 'sign_in_required');
    expect(forcedSignIn).toEqual([]);
  });
  it('AC-1: a second first-mint caller leaves the session the first one minted connected', async () => {
    // This caller read no session; the other caller's first mint commits just before this call creates its row,
    // so whichever call creates the row finds the minted session already there.
    oauth.findSession.mockResolvedValueOnce(null);
    const minted: ProjectMcpOAuthSession = row({
      status: 'connected', encryptedAccessToken: seal('cc-1'), accessTokenFingerprint: fingerprintOf('cc-1', KEY),
      accessTokenExpiresAt: CC_EXPIRES, lastRefreshAt: NOW, lastAttemptAt: NOW,
    });
    const stateOfCompetitor = () => { if (session === null) session = minted; };
    oauth.createSessionIfAbsent.mockImplementation(async () => { stateOfCompetitor(); return false; });
    oauth.upsertSession.mockImplementation(async (_id, write) => {
      stateOfCompetitor();
      session = { ...(session ?? row()), ...write };
      return session;
    });
    await run();
    expect(session).toMatchObject({ status: 'connected', accessTokenFingerprint: fingerprintOf('cc-1', KEY) });
    expect(seams.mint).not.toHaveBeenCalled();
  });
  it('reuses the token a preceding mint stored while this call waited for the lock', async () => {
    // The pre-lock read found no session; another caller's mint commits before this call's lock is taken.
    oauth.findSession.mockResolvedValueOnce(null);
    oauth.lockSession.mockImplementation(async (_id, run) => {
      session = row({
        status: 'connected', encryptedAccessToken: seal('cc-9'), accessTokenFingerprint: fingerprintOf('cc-9', KEY),
        accessTokenExpiresAt: new Date(NOW.getTime() + 600_000), lastAttemptAt: NOW,
      });
      return run(session);
    });
    await run();
    expect(oauth.lockSession).toHaveBeenCalledTimes(1);
    expect(seams.mint).not.toHaveBeenCalled();
    expect(session?.accessTokenFingerprint).toBe(fingerprintOf('cc-9', KEY));
  });
  it('writes nothing when the endpoint marker changed while waiting for the lock', async () => {
    servers.findByRowId.mockResolvedValue({ ...server, endpointChangedAt: NOW });
    const before = givenSession({ lastAttemptAt: new Date(NOW.getTime() - 60_000) });
    await run();
    expect(oauth.lockSession).toHaveBeenCalledTimes(1);
    expect(seams.mint).not.toHaveBeenCalled();
    expect(oauth.upsertSession).toHaveBeenCalledTimes(0);
    expect(session).toEqual(before);
  });
  it('marks an unopenable stored token unreadable instead of minting', async () => {
    storedToken({ encryptedAccessToken: 'broken' });
    await run();
    expect(seams.mint).not.toHaveBeenCalled();
    expect(session).toMatchObject({ status: 'sign_in_required', lastError: 'unreadable' });
  });
  it('re-mints a refused fresh token only after the attempt interval', async () => {
    storedToken({ accessTokenExpiresAt: new Date(NOW.getTime() + 600_000), lastAttemptAt: new Date(NOW.getTime() - 60_000) });
    await run(fingerprintOf('cc-0', KEY));
    expect(seams.mint).toHaveBeenCalledTimes(1);
    storedToken({ accessTokenExpiresAt: new Date(NOW.getTime() + 600_000), lastAttemptAt: new Date(NOW.getTime() - 10_000) });
    await run(fingerprintOf('cc-0', KEY));
    expect(seams.mint).toHaveBeenCalledTimes(1);
  });
  it('mints nothing for a server without a client id or an issuer', async () => {
    server.oauthIssuer = null;
    await run();
    expect(credentials.resolve).toHaveBeenCalledTimes(1);
    expect(seams.mint).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
});

describe('ProjectMcpOAuthTokens.currentGrant', () => {
  let service: import('./project-mcp-oauth-tokens').ProjectMcpOAuthTokens;
  let servers: ReturnType<typeof createMock<IProjectMcpServerRepository>>;
  let oauth: ReturnType<typeof createMock<IProjectMcpOAuthRepository>>;
  let credentials: ReturnType<typeof createMock<ProviderCredentialsService>>;
  let server: ProjectMcpServer;
  let current: ProjectMcpOAuthSession;

  beforeEach(async () => {
    servers = createMock<IProjectMcpServerRepository>();
    oauth = createMock<IProjectMcpOAuthRepository>();
    credentials = createMock<ProviderCredentialsService>();
    credentials.openSecret.mockImplementation((s) => { try { return store.open(s); } catch { return null; } });
    server = {
      id: 'row', projectId: 'project', serverId: 'docs', url: URL, authKind: 'oauth', oauthGrant: 'authorization_code',
      oauthClientId: 'client', oauthScope: null, oauthIssuer: null, endpointChangedAt: null,
    } as ProjectMcpServer;
    current = {
      id: 'session', serverRowId: 'row', status: 'connected', encryptedEntry: seal(JSON.stringify(ENTRY)),
      encryptedAccessToken: seal('at-1'), accessTokenFingerprint: fingerprintOf('at-1', KEY),
      accessTokenExpiresAt: new Date(NOW.getTime() + 600_000), lastError: null, lastAttemptAt: null,
      lastRefreshAt: null, connectedById: 'user', connectedAt: NOW, createdAt: NOW, updatedAt: NOW,
    };
    servers.findByServerId.mockResolvedValue(server);
    oauth.findSession.mockResolvedValue(current);
    const { ProjectMcpOAuthTokens } = await import('./project-mcp-oauth-tokens');
    service = new ProjectMcpOAuthTokens(servers, oauth, createMock<InstanceSecurityService>(), credentials);
  });

  it('AC-1: returns the current authorization_code token and fingerprint', async () => {
    const expiresAt = current.accessTokenExpiresAt;
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'token', key: 'at-1', expiresAt, fingerprint: current.accessTokenFingerprint });
  });
  it('AC-2: returns the current client_credentials token and fingerprint', async () => {
    server.oauthGrant = 'client_credentials';
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'token', key: 'at-1', expiresAt: current.accessTokenExpiresAt, fingerprint: current.accessTokenFingerprint });
  });
  it('AC-3: returns a token with a null expiry when no expiry is stored', async () => {
    current.accessTokenExpiresAt = null;
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'token', key: 'at-1', expiresAt: null, fingerprint: current.accessTokenFingerprint });
  });
  it('AC-4: requires sign-in for authorization_code without a session', async () => {
    oauth.findSession.mockResolvedValue(null);
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'sign_in_required' });
  });
  it('AC-5: requires sign-in for authorization_code in sign_in_required status', async () => {
    current.status = 'sign_in_required';
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'sign_in_required' });
  });
  it('AC-6: requires sign-in for client_credentials in sign_in_required status', async () => {
    server.oauthGrant = 'client_credentials'; current.status = 'sign_in_required';
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'sign_in_required' });
  });
  it('AC-7: returns none for client_credentials without a session', async () => {
    server.oauthGrant = 'client_credentials'; oauth.findSession.mockResolvedValue(null);
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'none' });
  });
  it('AC-8: returns none when the token expires inside the refresh margin', async () => {
    current.accessTokenExpiresAt = new Date(NOW.getTime() + 60_000);
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'none' });
  });
  it('AC-9: returns not_oauth for a static server', async () => {
    server.authKind = 'static';
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'not_oauth' });
  });
  it('AC-10: returns not_oauth when the project does not hold the server', async () => {
    servers.findByServerId.mockResolvedValue(null);
    expect(await service.currentGrant('project', 'foreign', NOW)).toEqual({ kind: 'not_oauth' });
  });
  it('AC-11: reads grant state without writing', async () => {
    await service.currentGrant('project', 'docs', NOW);
    expect(oauth.upsertSession).not.toHaveBeenCalled();
    expect(oauth.createSessionIfAbsent).not.toHaveBeenCalled();
    expect(oauth.resetSession).not.toHaveBeenCalled();
  });
  it('AC-12: requires sign-in when the stored access token cannot be opened', async () => {
    current.encryptedAccessToken = 'unopenable';
    expect(await service.currentGrant('project', 'docs', NOW)).toEqual({ kind: 'sign_in_required' });
  });
});
