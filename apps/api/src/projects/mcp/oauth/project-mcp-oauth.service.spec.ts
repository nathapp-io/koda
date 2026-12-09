import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { McpOAuthSignInError } from '@nathapp/nax-agent/mcp';
import { AppException, NotFoundAppException } from '@nathapp/nestjs-common';
import type { InstanceSecurityService } from '../../../auth/two-factor/instance-security.service';
import type { ProviderCredentialsService } from '../../../fleet/provider-credentials/provider-credentials.service';
import {
  type IProjectMcpOAuthRepository,
  type IProjectMcpServerRepository,
  type NewProjectMcpOAuthPending,
  type ProjectMcpOAuthSession,
  type ProjectMcpServer,
} from '../project-mcp.domain';
import { MCP_OAUTH_CLIENT_NAME, MCP_OAUTH_PENDING_TTL_MS } from './mcp-oauth.constants';
import { ProjectMcpOAuthService } from './project-mcp-oauth.service';

/**
 * thread-mcp US-007 — the Connect service's seams, without a database.
 *
 * `beginMcpOAuthSignIn` and `createMcpOAuthFetch` are the two things the service hands to nax-agent, and both
 * are mocked here: the begin seam because a real begin reaches an authorization server, the fetch factory
 * because the service must pass the fetch built for the instance allowlist, which a real one cannot prove.
 * Everything else — the repository, the vault and the instance security read — is a plain stub, so the spec
 * runs under `bun run test` with no Postgres.
 */
const seams = vi.hoisted(() => ({
  /** One tagged object per call, so a test can prove the service passed *that* fetch on. */
  createFetch: vi.fn(
    (privateHosts: readonly string[]) => ({ taggedFetchFor: privateHosts }) as unknown as typeof fetch,
  ),
  begin: vi.fn(),
}));

vi.mock('./mcp-oauth-fetch', () => ({ createMcpOAuthFetch: seams.createFetch }));
vi.mock('@nathapp/nax-agent/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nathapp/nax-agent/mcp')>()),
  beginMcpOAuthSignIn: seams.begin,
}));

const SERVER_URL = 'https://mcp.example.com/mcp';
const WEB_PUBLIC_URL = 'https://app.koda.test';
const REDIRECT_URI = `${WEB_PUBLIC_URL}/api/mcp-oauth/callback`;

/** The pending nax-agent answers; secret-grade, and compared back after the round trip through the vault. */
const PENDING = {
  serverUrl: SERVER_URL,
  redirectUri: REDIRECT_URI,
  state: 'state-1',
  codeVerifier: 'verifier-1',
  discoveryState: { authorizationServerUrl: 'https://auth.example.com', metadata: { issuer: 'https://auth.example.com' } },
};

const serverOf = (over: Partial<ProjectMcpServer> = {}): ProjectMcpServer => ({
  id: 'server-row-1',
  projectId: 'project-1',
  serverId: 'docs',
  url: SERVER_URL,
  headers: {},
  tokenHeader: null,
  authKind: 'oauth',
  oauthGrant: 'authorization_code',
  oauthClientId: null,
  oauthScope: null,
  oauthIssuer: null,
  tokenScheme: 'bearer',
  transport: 'http',
  allowedTools: null,
  timeoutMs: 60_000,
  enabled: true,
  instructions: null,
  approvedTools: {},
  readOnlyTools: [],
  pendingTools: [],
  endpointChangedAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});

const sessionOf = (over: Partial<ProjectMcpOAuthSession> = {}): ProjectMcpOAuthSession => ({
  id: 'session-1',
  serverRowId: 'server-row-1',
  status: 'connected',
  encryptedEntry: null,
  encryptedAccessToken: null,
  accessTokenFingerprint: null,
  accessTokenExpiresAt: null,
  lastError: null,
  connectedById: 'user-1',
  connectedAt: new Date(0),
  lastRefreshAt: null,
  lastAttemptAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});

describe('ProjectMcpOAuthService.connect', () => {
  const servers = { findByServerId: vi.fn<(projectId: string, serverId: string) => Promise<ProjectMcpServer | null>>() };
  const oauth = {
    findSession: vi.fn<(serverRowId: string) => Promise<ProjectMcpOAuthSession | null>>(),
    createPending: vi.fn<(pending: NewProjectMcpOAuthPending) => Promise<unknown>>(),
  };
  const instanceSecurity = { mcpPrivateHosts: vi.fn<() => Promise<string[]>>() };
  /** The vault as the service sees it: a reversible, tagged seal, so a test can open what was stored. */
  const credentials = {
    sealSecret: vi.fn((plaintext: string) => ({ encryptedKey: `sealed:${plaintext}`, fingerprint: 'fp' })),
    openSecret: vi.fn((encryptedKey: string) =>
      encryptedKey.startsWith('sealed:') ? encryptedKey.slice('sealed:'.length) : null,
    ),
    assertEnabled: vi.fn(),
  };

  const service = new ProjectMcpOAuthService(
    servers as unknown as IProjectMcpServerRepository,
    oauth as unknown as IProjectMcpOAuthRepository,
    instanceSecurity as unknown as InstanceSecurityService,
    credentials as unknown as ProviderCredentialsService,
  );

  /** The input the one begin call of a test received. */
  const beginInput = (): {
    serverUrl: string;
    oauth?: Record<string, unknown>;
    redirectUri: string;
    clientName: string;
    fetch: unknown;
    entry?: Record<string, unknown>;
  } => seams.begin.mock.calls[0]?.[0] as never;

  const connect = (over: Partial<Parameters<ProjectMcpOAuthService['connect']>[0]> = {}) =>
    service.connect({
      projectId: 'project-1',
      serverId: 'docs',
      startedById: 'user-1',
      webPublicUrl: WEB_PUBLIC_URL,
      ...over,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    servers.findByServerId.mockResolvedValue(serverOf());
    oauth.findSession.mockResolvedValue(null);
    oauth.createPending.mockImplementation(async (pending: NewProjectMcpOAuthPending) => pending);
    instanceSecurity.mcpPrivateHosts.mockResolvedValue(['mcp.lan']);
    seams.begin.mockResolvedValue({ authorizationUrl: new URL('https://auth.example.com/authorize?x=1'), pending: PENDING });
  });

  it('AC-3: passes the fetch built for the instance MCP private hosts', async () => {
    await connect();

    expect(instanceSecurity.mcpPrivateHosts).toHaveBeenCalledTimes(1);
    expect(seams.createFetch).toHaveBeenCalledExactlyOnceWith(['mcp.lan']);
    expect(beginInput().fetch).toBe(seams.createFetch.mock.results[0]?.value);
  });

  it('AC-4: passes the grant and the stored client id, and no scope the server does not set', async () => {
    servers.findByServerId.mockResolvedValue(serverOf({ oauthClientId: 'c1' }));

    await connect();

    expect(beginInput().oauth).toEqual({ grant: 'authorization_code', clientId: 'c1' });
  });

  it('AC-5: passes the opened stored entry of a connected session', async () => {
    const entry = {
      url: SERVER_URL,
      clientInformation: { client_id: 'c1' },
      redirectUri: REDIRECT_URI,
      tokens: { access_token: 'at-1', refresh_token: 'rt-1' },
      savedAt: new Date(0).toISOString(),
    };
    oauth.findSession.mockResolvedValue(sessionOf({ encryptedEntry: `sealed:${JSON.stringify(entry)}` }));

    await connect();

    expect(credentials.openSecret).toHaveBeenCalledWith(`sealed:${JSON.stringify(entry)}`);
    expect(beginInput().entry).toEqual(entry);
  });

  it('passes the server url, the callback redirect and the client name', async () => {
    await connect();

    expect(beginInput()).toMatchObject({
      serverUrl: SERVER_URL,
      redirectUri: REDIRECT_URI,
      clientName: MCP_OAUTH_CLIENT_NAME,
    });
    expect(beginInput().entry).toBeUndefined();
  });

  it('stores the sealed pending with the pending TTL from the call clock, and answers the authorization url', async () => {
    const now = new Date('2026-09-30T10:00:00.000Z');

    const answer = await connect({ now: () => now });

    expect(answer).toEqual({ authorizationUrl: 'https://auth.example.com/authorize?x=1' });
    expect(credentials.sealSecret).toHaveBeenCalledExactlyOnceWith(JSON.stringify(PENDING));
    expect(oauth.createPending).toHaveBeenCalledExactlyOnceWith({
      state: 'state-1',
      serverRowId: 'server-row-1',
      projectId: 'project-1',
      startedById: 'user-1',
      encryptedPending: `sealed:${JSON.stringify(PENDING)}`,
      expiresAt: new Date(now.getTime() + MCP_OAUTH_PENDING_TTL_MS),
    });
  });

  it('refuses a server the project does not hold without beginning a sign-in', async () => {
    servers.findByServerId.mockResolvedValue(null);

    const error = await connect({ serverId: 'missing' }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(NotFoundAppException);
    expect((error as NotFoundAppException).prefix).toBe('projects.mcpServerNotFound');
    expect(seams.begin).not.toHaveBeenCalled();
    expect(oauth.createPending).not.toHaveBeenCalled();
  });

  it('refuses non-interactive grants before checking the vault or beginning', async () => {
    servers.findByServerId.mockResolvedValue(serverOf({ oauthGrant: 'client_credentials' }));

    const error = await connect().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).prefix).toBe('projects.mcpOAuthNotInteractive');
    expect((error as AppException).httpStatus).toBe(400);
    expect(credentials.assertEnabled).not.toHaveBeenCalled();
    expect(seams.begin).not.toHaveBeenCalled();
  });

  it('checks the vault before requiring the web URL', async () => {
    credentials.assertEnabled.mockImplementationOnce(() => {
      throw new AppException(503, {}, 'fleet.providerCredentials.vaultOff', 503);
    });

    const error = await connect({ webPublicUrl: null }).catch((thrown: unknown) => thrown);

    expect((error as AppException).prefix).toBe('fleet.providerCredentials.vaultOff');
    expect(seams.begin).not.toHaveBeenCalled();
  });

  it('AC-9: logs one warning when begin fails without persisting pending state', async () => {
    const loggerWarn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    seams.begin.mockRejectedValueOnce(new McpOAuthSignInError('discovery failed', 'begin_failed'));

    const error = await connect().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).prefix).toBe('projects.mcpOAuthBeginFailed');
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0]?.[0]).toContain('discovery failed');
    expect(oauth.createPending).not.toHaveBeenCalled();
    loggerWarn.mockRestore();
  });

  it('rejects a non-https authorization URL without storing pending state', async () => {
    seams.begin.mockResolvedValueOnce({ authorizationUrl: new URL('http://auth.example.com/a'), pending: PENDING });

    const error = await connect().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).prefix).toBe('projects.mcpOAuthBeginFailed');
    expect(oauth.createPending).not.toHaveBeenCalled();
  });

  it('refuses to begin when the instance has no web public URL to return to', async () => {
    const error = await connect({ webPublicUrl: null }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).prefix).toBe('projects.mcpOAuthWebUrlMissing');
    expect((error as AppException).httpStatus).toBe(503);
    expect(seams.begin).not.toHaveBeenCalled();
  });
});
