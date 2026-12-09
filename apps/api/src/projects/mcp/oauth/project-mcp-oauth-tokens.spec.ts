import { createMock } from '@golevelup/ts-vitest';
import { McpAuthRequiredError } from '@nathapp/nax-agent/mcp';
import type { InstanceSecurityService } from '../../../auth/two-factor/instance-security.service';
import type { ProviderCredentialsService } from '../../../fleet/provider-credentials/provider-credentials.service';
import { LocalSecretStore, fingerprintOf } from '../../../fleet/provider-credentials/secret-store';
import type { IProjectMcpOAuthRepository, IProjectMcpServerRepository, ProjectMcpOAuthSession, ProjectMcpServer } from '../project-mcp.domain';
import { MCP_OAUTH_REQUEST_DEADLINE_MS } from './mcp-oauth.constants';

const seams = vi.hoisted(() => ({ refresh: vi.fn(), createFetch: vi.fn(), fetch: vi.fn() }));
vi.mock('@nathapp/nax-agent/mcp', async (original) => ({
  ...await original<typeof import('@nathapp/nax-agent/mcp')>(),
  refreshMcpOAuthSession: seams.refresh,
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
    seams.createFetch.mockReset().mockReturnValue(seams.fetch);
    servers = createMock<IProjectMcpServerRepository>();
    oauth = createMock<IProjectMcpOAuthRepository>();
    security = createMock<InstanceSecurityService>();
    credentials = createMock<ProviderCredentialsService>();
    credentials.openSecret.mockImplementation((s) => { try { return store.open(s); } catch { return null; } });
    credentials.sealSecret.mockImplementation((s) => store.seal(s));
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
  it('does nothing for missing, static, client_credentials servers or absent sessions', async () => {
    servers.findByServerId.mockResolvedValueOnce(null); await run();
    server.authKind = 'static'; await run();
    server.authKind = 'oauth'; server.oauthGrant = 'client_credentials'; await run();
    server.oauthGrant = 'authorization_code'; oauth.findSession.mockResolvedValueOnce(null); await run();
    expect(seams.refresh).not.toHaveBeenCalled(); expect(oauth.upsertSession).not.toHaveBeenCalled();
  });
  it('catches repository failures without throwing', async () => {
    servers.findByServerId.mockRejectedValue(new Error('database unavailable'));
    await expect(run()).resolves.toBeUndefined();
  });
});
