import { beforeEach, describe, expect, it, vi } from 'vitest';
import { noteAuditWrite, runInAuditScope } from '../../../action-context/audit-coverage';
import { McpOAuthCallbackController } from './mcp-oauth-callback.controller';
import { Logger } from '@nestjs/common';
import { McpOAuthSignInError } from '@nathapp/nax-agent/mcp';
import { AppException, NotFoundAppException } from '@nathapp/nestjs-common';
import type { AuditRecorder } from '../../../audit/audit-recorder.service';
import type { KodaPrincipal } from '../../../auth/principal/koda-principal.types';
import type { InstanceSecurityService } from '../../../auth/two-factor/instance-security.service';
import type { ProviderCredentialsService } from '../../../fleet/provider-credentials/provider-credentials.service';
import type { PermissionService } from '../../../permissions/permission.service';
import type { ProjectAccessService } from '../../project-access.service';
import {
  type IProjectMcpOAuthRepository,
  type IProjectMcpServerRepository,
  type NewProjectMcpOAuthPending,
  type ProjectMcpOAuthPending,
  type ProjectMcpOAuthSession,
  type ProjectMcpOAuthSessionWrite,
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
  finish: vi.fn(),
}));

vi.mock('./mcp-oauth-fetch', () => ({ createMcpOAuthFetch: seams.createFetch }));
vi.mock('@nathapp/nax-agent/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nathapp/nax-agent/mcp')>()),
  beginMcpOAuthSignIn: seams.begin,
  finishMcpOAuthSignIn: seams.finish,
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
  oauthGeneration: 0,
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
    { findSlugById: vi.fn() } as unknown as ProjectAccessService,
    { can: vi.fn() } as unknown as PermissionService,
    { audited: vi.fn() } as unknown as AuditRecorder,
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
      // Branch review B1: the flow is bound to the versions the begin read.
      endpointChangedAt: null,
      oauthGeneration: 0,
    });
  });

  /**
   * Branch review B1: discovery takes seconds, and a settings PATCH can commit inside that window. The pending
   * row would then look newer than the edit, so the callback's fence would pass and the old endpoint's token
   * would be stored for the new endpoint. The repository refuses to store the row and this call answers the
   * begin's own 502 — nothing is left for a callback to redeem.
   */
  it('B1: refuses the begin with a 502 when the server changed while it ran, storing nothing', async () => {
    servers.findByServerId.mockResolvedValue(serverOf({ endpointChangedAt: new Date(5), oauthGeneration: 3 }));
    oauth.createPending.mockResolvedValueOnce(null);
    const loggerWarn = vi.spyOn(Logger.prototype, 'warn').mockClear();

    const error = await connect().catch((thrown: unknown) => thrown);

    expect(oauth.createPending).toHaveBeenCalledWith(expect.objectContaining({
      endpointChangedAt: new Date(5),
      oauthGeneration: 3,
    }));
    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).prefix).toBe('projects.mcpOAuthBeginFailed');
    expect((error as AppException).httpStatus).toBe(502);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    loggerWarn.mockRestore();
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

/**
 * thread-mcp US-009 — the callback's finish seam, without a database.
 *
 * The one thing a DB-backed spec cannot prove is *which* fetch the service handed nax-agent: a real
 * `createMcpOAuthFetch` is a closure over the instance allowlist, so the spec mocks the factory and compares the
 * object identity. Everything else here — the repositories, the vault, the project read, the permission check and
 * the audited transaction — is a plain stub.
 */
describe('ProjectMcpOAuthService.finish', () => {
  const servers = {
    findByRowId: vi.fn<(serverRowId: string) => Promise<ProjectMcpServer | null>>(),
    lockByServerId: vi.fn<(projectId: string, serverId: string) => Promise<ProjectMcpServer | null>>(),
  };
  const oauth = {
    takePending: vi.fn<(state: string, startedById: string) => Promise<ProjectMcpOAuthPending | null>>(),
    findPending: vi.fn<(state: string) => Promise<ProjectMcpOAuthPending | null>>(),
    upsertSession: vi.fn<(serverRowId: string, write: ProjectMcpOAuthSessionWrite) => Promise<unknown>>(),
  };
  const instanceSecurity = { mcpPrivateHosts: vi.fn<() => Promise<string[]>>() };
  /** The vault as the service sees it: a reversible, tagged seal, so a test can open what was stored. */
  const credentials = {
    sealSecret: vi.fn((plaintext: string) => ({
      encryptedKey: `sealed:${plaintext}`,
      fingerprint: `fp:${plaintext}`,
    })),
    openSecret: vi.fn((encryptedKey: string) =>
      encryptedKey.startsWith('sealed:') ? encryptedKey.slice('sealed:'.length) : null,
    ),
    assertEnabled: vi.fn(),
  };
  const access = { findSlugById: vi.fn<(projectId: string) => Promise<string | null>>() };
  const permissions = { can: vi.fn() };
  /** The audited transaction, as the service uses it: the work runs, then the entries are derived from it. */
  const audit = {
    audited: vi.fn(async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
      const result = await fn();
      entriesOf(result);
      return result;
    }),
  };

  const service = new ProjectMcpOAuthService(
    servers as unknown as IProjectMcpServerRepository,
    oauth as unknown as IProjectMcpOAuthRepository,
    instanceSecurity as unknown as InstanceSecurityService,
    credentials as unknown as ProviderCredentialsService,
    access as unknown as ProjectAccessService,
    permissions as unknown as PermissionService,
    audit as unknown as AuditRecorder,
  );

  /** The begun sign-in the pending row holds, sealed the way Connect seals it. */
  const pendingRow: ProjectMcpOAuthPending = {
    id: 'pending-1',
    state: PENDING.state,
    serverRowId: 'server-row-1',
    projectId: 'project-1',
    startedById: 'user-1',
    encryptedPending: `sealed:${JSON.stringify(PENDING)}`,
    expiresAt: new Date('2099-01-01T00:00:00.000Z'),
    // Branch reviews B1 and B4: the versions the begin captured. The default server fixture carries the same
    // ones, so a callback over an untouched server passes both fences.
    endpointChangedAt: null,
    oauthGeneration: 0,
    createdAt: new Date(0),
  };

  /** The entry nax-agent answers for a finished sign-in. */
  const ENTRY = {
    url: SERVER_URL,
    redirectUri: REDIRECT_URI,
    tokens: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 },
    savedAt: new Date(0).toISOString(),
  };

  const principal = { actorType: 'user', id: 'user-1' } as unknown as KodaPrincipal;

  /** The input the one finish call of a test received. */
  const finishInput = (): { pending: unknown; callback: unknown; clientName: string; fetch: unknown } =>
    seams.finish.mock.calls[0]?.[0] as never;

  const finish = (over: Partial<Parameters<ProjectMcpOAuthService['finish']>[0]> = {}) =>
    service.finish({ principal, callback: { code: 'c', state: PENDING.state }, ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    servers.findByRowId.mockResolvedValue(serverOf());
    servers.lockByServerId.mockResolvedValue(serverOf());
    // Like the repository: the row is taken only by the principal that began it.
    oauth.takePending.mockImplementation(async (_state, startedById) => (startedById === pendingRow.startedById ? pendingRow : null));
    oauth.findPending.mockResolvedValue(pendingRow);
    oauth.upsertSession.mockResolvedValue(sessionOf());
    instanceSecurity.mcpPrivateHosts.mockResolvedValue(['mcp.lan']);
    access.findSlugById.mockResolvedValue('project-one');
    permissions.can.mockResolvedValue({ allowed: true, reason: 'granted' });
    seams.finish.mockResolvedValue(ENTRY);
  });

  it('AC-9: passes the fetch built for the instance MCP private hosts', async () => {
    await finish();

    expect(instanceSecurity.mcpPrivateHosts).toHaveBeenCalledTimes(1);
    expect(seams.createFetch).toHaveBeenCalledExactlyOnceWith(['mcp.lan']);
    expect(finishInput().fetch).toBe(seams.createFetch.mock.results[0]?.value);
  });

  it('finishes with the opened pending, the callback and the client name', async () => {
    await finish();

    expect(credentials.openSecret).toHaveBeenCalledWith(pendingRow.encryptedPending);
    expect(finishInput()).toMatchObject({
      pending: PENDING,
      callback: { code: 'c', state: PENDING.state },
      clientName: MCP_OAUTH_CLIENT_NAME,
    });
  });

  it('AC-1: an unknown state redirects to the fixed expired location', async () => {
    oauth.takePending.mockResolvedValueOnce(null);
    oauth.findPending.mockResolvedValueOnce(null);

    const answer = await finish();

    expect(answer.location).toBe('/?mcpOAuth=failed&mcpOAuthError=expired');
    expect(seams.finish).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });

  it('AC-4/5/6: wrong user refuses without consuming the state, a session or an audit', async () => {
    const other = { actorType: 'user', id: 'user-2' } as unknown as KodaPrincipal;

    const answer = await finish({ principal: other });

    expect(answer.location).toBe('/project-one/settings?tab=project&mcpOAuth=failed&mcpOAuthError=wrong_user&mcpServer=docs');
    // v0.5.7 pre-release review: the take is scoped to the starter, so another user's visit leaves the row for them.
    expect(oauth.takePending).toHaveBeenCalledExactlyOnceWith(PENDING.state, 'user-2');
    expect(oauth.findPending).toHaveBeenCalledExactlyOnceWith(PENDING.state);
    expect(seams.finish).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
    expect(audit.audited).not.toHaveBeenCalled();
  });

  it('another user seeing an expired sign-in is sent to the expired location, not wrong_user', async () => {
    const other = { actorType: 'user', id: 'user-2' } as unknown as KodaPrincipal;
    oauth.findPending.mockResolvedValueOnce({ ...pendingRow, expiresAt: new Date(0) });

    const answer = await finish({ principal: other });

    expect(answer.location).toBe('/?mcpOAuth=failed&mcpOAuthError=expired');
    expect(servers.findByRowId).not.toHaveBeenCalled();
  });

  it('AC-7/8: revoked permission refuses before finishing', async () => {
    permissions.can.mockResolvedValueOnce({ allowed: false, reason: 'denied' });

    const answer = await finish();

    expect(answer.location).toContain('mcpOAuthError=not_found');
    expect(seams.finish).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });

  it('AC-2/3: consumes an expired pending row and redirects home without finishing or writing a session', async () => {
    oauth.takePending.mockResolvedValueOnce({ ...pendingRow, expiresAt: new Date(0) });

    const answer = await finish();

    expect(answer.location).toBe('/?mcpOAuth=failed&mcpOAuthError=expired');
    expect(oauth.takePending).toHaveBeenCalledWith(PENDING.state, 'user-1');
    expect(seams.finish).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
    expect(audit.audited).not.toHaveBeenCalled();
  });

  it('AC-9/10: finish refusal redirects with a fixed error and writes neither session nor audit', async () => {
    seams.finish.mockRejectedValueOnce(new Error('access_denied: sensitive authorization server response'));

    const answer = await finish();

    expect(answer.location).toBe('/project-one/settings?tab=project&mcpOAuth=failed&mcpOAuthError=refused&mcpServer=docs');
    expect(answer.location).not.toContain('access_denied');
    expect(oauth.upsertSession).not.toHaveBeenCalled();
    expect(audit.audited).not.toHaveBeenCalled();
  });

  it('AC-11/12: an error callback never exposes the authorization server error text', async () => {
    seams.finish.mockRejectedValueOnce(new Error('authorization error'));

    const answer = await finish({ callback: { state: PENDING.state, error: 'access_denied' } });

    expect(answer.location).toContain('mcpOAuthError=refused');
    expect(answer.location).not.toContain('access_denied');
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });

  it('AC-14: refuses a callback after endpoint settings changed', async () => {
    servers.findByRowId.mockResolvedValueOnce(serverOf({ endpointChangedAt: new Date(1) }));

    const answer = await finish();

    expect(answer.location).toContain('mcpOAuthError=refused');
    expect(seams.finish).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });

  it('AC-13: runs wrong-user refusal under the audit throw guard and redirects 302 without an audit entry', async () => {
    const other = { actorType: 'user', id: 'user-2' } as unknown as KodaPrincipal;
    oauth.takePending.mockImplementationOnce(async () => {
      noteAuditWrite('ProjectMcpOAuthPending.delete');
      return null;
    });
    const controller = new McpOAuthCallbackController(service);
    const reply = { redirect: vi.fn() };

    await runInAuditScope('mcp-oauth-callback', async () => {
      await controller.callback(undefined, PENDING.state, undefined, undefined, other, reply);
    });

    expect(reply.redirect).toHaveBeenCalledExactlyOnceWith(
      '/project-one/settings?tab=project&mcpOAuth=failed&mcpOAuthError=wrong_user&mcpServer=docs',
      302,
    );
    expect(audit.audited).not.toHaveBeenCalled();
  });

  it('AC-14: rechecks the endpoint marker under the server lock after OAuth finish', async () => {
    servers.lockByServerId.mockResolvedValueOnce(serverOf({ endpointChangedAt: new Date(1) }));

    const answer = await finish();

    expect(seams.finish).toHaveBeenCalledOnce();
    expect(servers.lockByServerId).toHaveBeenCalledExactlyOnceWith('project-1', 'docs');
    expect(answer.location).toContain('mcpOAuthError=refused');
    expect(oauth.upsertSession).not.toHaveBeenCalled();
  });

  it('AC-15: treats vault sealing failure as a refusal', async () => {
    credentials.sealSecret.mockImplementationOnce(() => { throw new Error('vault is off'); });

    const answer = await finish();

    expect(answer.location).toContain('mcpOAuthError=refused');
    expect(oauth.upsertSession).not.toHaveBeenCalled();
    expect(audit.audited).not.toHaveBeenCalled();
  });

  /**
   * Branch review B3: the vault can be switched off between Connect and the callback, and `openSecret` refuses
   * with its 503 before it looks at the ciphertext. That used to escape the finish as a 503 the browser cannot
   * act on; it is a refused sign-in like any other, and the pending row is already consumed.
   */
  it('B3: a callback over a sealed flow the disabled vault cannot open answers the refused redirect', async () => {
    credentials.openSecret.mockImplementationOnce(() => {
      throw new AppException(503, {}, 'fleet.providerCredentials.vaultOff', 503);
    });

    const answer = await finish();

    expect(answer.location).toBe('/project-one/settings?tab=project&mcpOAuth=failed&mcpOAuthError=refused&mcpServer=docs');
    expect(oauth.takePending).toHaveBeenCalledWith(PENDING.state, 'user-1');
    expect(seams.finish).not.toHaveBeenCalled();
    expect(oauth.upsertSession).not.toHaveBeenCalled();
    expect(audit.audited).not.toHaveBeenCalled();
  });

  /**
   * Branch review B4: a Disconnect advances the server's sign-in generation. A callback that redeemed its
   * pending row and is exchanging the code must not reconnect the server afterwards — and the check is taken
   * under the server row's lock, at the write, so it sees the generation the Disconnect committed.
   */
  it('B4: refuses a callback whose sign-in generation was advanced by a Disconnect', async () => {
    servers.lockByServerId.mockResolvedValueOnce(serverOf({ oauthGeneration: 1 }));

    const answer = await finish();

    // The exchange already ran (the pending row was redeemed before the Disconnect), and the write is refused.
    expect(seams.finish).toHaveBeenCalledOnce();
    expect(servers.lockByServerId).toHaveBeenCalledExactlyOnceWith('project-1', 'docs');
    expect(answer.location).toContain('mcpOAuthError=refused');
    expect(oauth.upsertSession).not.toHaveBeenCalled();
    expect(audit.audited).toHaveBeenCalledOnce();
  });

  it('B4: a callback whose bound versions still match writes the session', async () => {
    const answer = await finish();

    expect(answer.location).toBe('/project-one/settings?tab=project&mcpOAuth=connected&mcpServer=docs');
    expect(oauth.upsertSession).toHaveBeenCalledOnce();
  });
});

/**
 * Branch review B4 — Disconnect as the fence of a callback already in flight.
 *
 * The session, the pending rows and the sign-in generation advance are one transaction, so there is no window
 * in which the server is disconnected but its generation still admits a callback. With no session the advance
 * and the pending cleanup run under the pending bookkeeping, because there is nothing for a human to see.
 */
describe('ProjectMcpOAuthService.disconnect', () => {
  const servers = {
    findByServerId: vi.fn<(projectId: string, serverId: string) => Promise<ProjectMcpServer | null>>(),
    bumpOAuthGeneration: vi.fn<(serverRowId: string) => Promise<number>>(),
  };
  const oauth = {
    deleteSession: vi.fn<(serverRowId: string) => Promise<boolean>>(),
    deletePendingForServer: vi.fn<(serverRowId: string) => Promise<number>>(),
  };
  /** The audited transaction as the service uses it: the work runs, then its entries are derived from it. */
  const audit = {
    audited: vi.fn(async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
      const result = await fn();
      entriesOf(result);
      return result;
    }),
  };

  const service = new ProjectMcpOAuthService(
    servers as unknown as IProjectMcpServerRepository,
    oauth as unknown as IProjectMcpOAuthRepository,
    { mcpPrivateHosts: vi.fn() } as unknown as InstanceSecurityService,
    { sealSecret: vi.fn(), openSecret: vi.fn(), assertEnabled: vi.fn() } as unknown as ProviderCredentialsService,
    { findSlugById: vi.fn() } as unknown as ProjectAccessService,
    { can: vi.fn() } as unknown as PermissionService,
    audit as unknown as AuditRecorder,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    servers.findByServerId.mockResolvedValue(serverOf());
    servers.bumpOAuthGeneration.mockResolvedValue(1);
    oauth.deleteSession.mockResolvedValue(true);
    oauth.deletePendingForServer.mockResolvedValue(1);
  });

  it('B4: advances the generation inside the audited transaction that deletes the session', async () => {
    await service.disconnect('project-1', 'docs');

    expect(audit.audited).toHaveBeenCalledOnce();
    expect(servers.bumpOAuthGeneration).toHaveBeenCalledExactlyOnceWith('server-row-1');
    expect(oauth.deleteSession).toHaveBeenCalledWith('server-row-1');
    expect(oauth.deletePendingForServer).toHaveBeenCalledWith('server-row-1');
    // The advance is written before the deletes, so a callback that takes the lock afterwards sees it.
    expect(servers.bumpOAuthGeneration.mock.invocationCallOrder[0])
      .toBeLessThan(oauth.deleteSession.mock.invocationCallOrder[0] ?? Infinity);
  });

  it('B4: a no-session Disconnect advances the generation too, under the pending bookkeeping', async () => {
    oauth.deleteSession.mockResolvedValue(false);

    await service.disconnect('project-1', 'docs');

    expect(servers.bumpOAuthGeneration).toHaveBeenCalledTimes(1);
    expect(oauth.deletePendingForServer).toHaveBeenCalledExactlyOnceWith('server-row-1');
  });

  it('answers the MCP server 404 for a server the project does not hold, changing nothing', async () => {
    servers.findByServerId.mockResolvedValue(null);

    const error = await service.disconnect('project-1', 'docs').catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(NotFoundAppException);
    expect(servers.bumpOAuthGeneration).not.toHaveBeenCalled();
  });
});
