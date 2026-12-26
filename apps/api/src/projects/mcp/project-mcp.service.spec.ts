import { describe, expect, it, vi } from 'vitest';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { PROJECT_MCP_SERVERS_MAX, type ProjectMcpServer } from './project-mcp.domain';
import { ProjectMcpService } from './project-mcp.service';

/**
 * thread-mcp US-003 / US-005 (review B2, B8) — the two decisions `ProjectMcpService` takes before it
 * writes, both of which read a row another request can change:
 *
 * - an endpoint edit clears the server's approved, read-only and pending tools, and "did the endpoint
 *   change" is decided on the row as the write sees it — the repository hands that row back from a
 *   `FOR UPDATE` read, so a PATCH that looks unchanged next to the client's snapshot is compared with
 *   the state the other request committed;
 * - a project holds at most {@link PROJECT_MCP_SERVERS_MAX} servers, so the settings list a project
 *   reads is never silently truncated, and the quota is counted under the project's row lock.
 *
 * The repository is a plain object: these are decisions, not a database round trip.
 */

const server = (over: Partial<ProjectMcpServer> = {}): ProjectMcpServer => ({
  id: 'srv-1',
  projectId: 'p1',
  serverId: 'docs',
  url: 'https://docs.example/mcp',
  // The mapping creates prototypes-less records (`stringRecord`), which a plain object compare must still accept.
  headers: Object.assign(Object.create(null) as Record<string, string>, { 'X-Org': 'koda' }),
  tokenHeader: null,
  authKind: 'static',
  oauthGrant: null,
  oauthClientId: null,
  oauthScope: null,
  oauthIssuer: null,
  tokenScheme: 'bearer',
  // thread-mcp US-002: the generated row type requires the column, so the fixture carries its default.
  transport: 'http',
  allowedTools: null,
  timeoutMs: 60_000,
  enabled: true,
  instructions: null,
  approvedTools: { search: '0123456789abcdef' },
  readOnlyTools: ['search'],
  pendingTools: [{
    name: 'fetch', reason: 'absent-from-lock', schemaHash: 'fedcba9876543210', description: '', at: '2026-12-23T09:00:00.000Z',
  }],
  endpointChangedAt: null,
  oauthGeneration: 0,
  createdAt: new Date('2026-12-23T09:00:00.000Z'),
  updatedAt: new Date('2026-12-23T09:00:00.000Z'),
  ...over,
});

interface RepositoryStub {
  listByProject: ReturnType<typeof vi.fn>;
  findByServerId: ReturnType<typeof vi.fn>;
  lockByServerId: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  patch: ReturnType<typeof vi.fn>;
  approveTools: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  replacePendingTools: ReturnType<typeof vi.fn>;
  lockProjectAndCountServers: ReturnType<typeof vi.fn>;
}

function fixture(current: ProjectMcpServer | null) {
  const repository: RepositoryStub = {
    listByProject: vi.fn(async () => (current === null ? [] : [current])),
    findByServerId: vi.fn(async () => current),
    lockByServerId: vi.fn(async () => current),
    insert: vi.fn(async (data: { serverId: string; url: string }) => server({ serverId: data.serverId, url: data.url })),
    patch: vi.fn(async () => (current === null ? null : { ...current, ...{} })),
    approveTools: vi.fn(async () => current),
    remove: vi.fn(async () => current !== null),
    replacePendingTools: vi.fn(async () => current !== null),
    lockProjectAndCountServers: vi.fn(async () => 0),
  };
  const audit = { audited: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  const oauth = {
    resetSession: vi.fn(async () => null),
    deletePendingForServer: vi.fn(async () => 0),
    findSession: vi.fn(async () => null),
    findSessions: vi.fn(async () => []),
    findConnectedByNames: vi.fn(async () => new Map<string, string>()),
  };
  const instanceSecurity = { mcpPrivateHosts: vi.fn(async () => [] as string[]) };
  const service = new ProjectMcpService(
    repository as never,
    audit as never,
    instanceSecurity as never,
    oauth as never,
  );
  return { service, repository, audit, oauth };
}

describe('ProjectMcpService.assertApproval — tool pins', () => {
  const approval = (...pins: string[]) => ({ tools: pins.map((schemaHash, i) => ({ name: `tool${i}`, schemaHash })), readOnly: [] });

  it('accepts old 16 and new 64 character pins in one approval', () => {
    expect(() => fixture(server()).service.assertApproval(approval('0123456789abcdef', 'b'.repeat(64)))).not.toThrow();
  });
  it.each(['b'.repeat(32), 'b'.repeat(65), 'B'.repeat(64)])('refuses the pin %s', (pin) => {
    expect(() => fixture(server()).service.assertApproval(approval(pin))).toThrow(expect.objectContaining({ prefix: 'projects.mcpApprovalInvalid' }));
  });
});

describe('ProjectMcpService.update — the endpoint decision is taken on the locked row (review B2)', () => {
  it('clears the tool state when the locked row already carries another endpoint', async () => {
    // The client saw https://docs.example/mcp; another request committed https://other.example/mcp and an
    // admin approved tools against it. This PATCH writes the old URL back, so those approvals must go.
    const { service, repository } = fixture(server({
      url: 'https://other.example/mcp',
      approvedTools: { 'other-search': 'ffffffffffffffff' },
      readOnlyTools: ['other-search'],
      pendingTools: [],
    }));

    await service.update('p1', 'docs', { url: 'https://docs.example/mcp', timeoutMs: 30_000 });

    expect(repository.lockByServerId).toHaveBeenCalledWith('p1', 'docs');
    expect(repository.findByServerId).not.toHaveBeenCalled();
    expect(repository.patch).toHaveBeenCalledWith('p1', 'docs', {
      url: 'https://docs.example/mcp',
      timeoutMs: 30_000,
      approvedTools: {},
      readOnlyTools: [],
      pendingTools: [],
      // Pre-release review R6: an endpoint change is stamped, so older approvals and sessions stop counting.
      endpointChangedAt: expect.any(Date),
    });
  });

  it('keeps the tool state when the locked row names the same endpoint, even with the same headers resent', async () => {
    const { service, repository } = fixture(server());

    await service.update('p1', 'docs', { headers: { 'X-Org': 'koda' }, timeoutMs: 30_000 });

    // A PATCH that resends the configuration it read changes nothing about the endpoint, so the approvals stay:
    // a plain JSON body compared with the mapping's prototype-less record is still the same header set.
    expect(repository.patch).toHaveBeenCalledWith('p1', 'docs', { headers: { 'X-Org': 'koda' }, timeoutMs: 30_000 });
  });

  it('validates the merged configuration the transaction holds, not a snapshot taken before it', async () => {
    const { service, repository } = fixture(server({ tokenHeader: 'Authorization' }));

    // The locked row carries a token header, so a header of the same name is refused even though a snapshot read
    // before the lock could have shown none.
    await expect(service.update('p1', 'docs', { headers: { authorization: 'x' } }))
      .rejects.toThrow(/projects\.mcpConfigurationInvalid/);
    expect(repository.patch).not.toHaveBeenCalled();
  });

  it('answers 404 and writes nothing when the project has no such server', async () => {
    const { service, repository } = fixture(null);

    await expect(service.update('p1', 'docs', { timeoutMs: 30_000 })).rejects.toThrow(/projects\.mcpServerNotFound/);
    expect(repository.patch).not.toHaveBeenCalled();
  });
});

describe('ProjectMcpService.update — the transport (thread-mcp US-002)', () => {
  /**
   * A patch reaches `update` from two places: the HTTP pipe, which runs the DTO, and a replay path that re-parses a
   * frozen body without it. The service is therefore the last gate on `transport`, and it must refuse a value the
   * DTO would have refused identically — the same 400 naming the field, and no write.
   */
  it('refuses a transport the DTO does not know, naming the field, and writes nothing', async () => {
    const { service, repository } = fixture(server());

    const attempt = service.update('p1', 'docs', { transport: 'ftp' as never });

    await expect(attempt).rejects.toBeInstanceOf(ValidationAppException);
    await expect(attempt).rejects.toMatchObject({ httpStatus: 400, args: { field: 'transport' } });
    expect(repository.patch).not.toHaveBeenCalled();
  });
});

describe('ProjectMcpService OAuth settings', () => {
  it('rejects an OAuth configuration without a grant and names oauthGrant', async () => {
    const { service, repository } = fixture(null);
    await expect(service.create('p1', {
      serverId: 'docs', url: 'https://docs.example/mcp', authKind: 'oauth',
    } as never)).rejects.toMatchObject({ httpStatus: 400, args: { field: 'oauthGrant' } });
    expect(repository.insert).not.toHaveBeenCalled();
  });

  it('rejects invalid OAuth configuration fields with the field-specific error', async () => {
    const cases: Array<{ config: Record<string, unknown>; field: string; code?: string }> = [
      { config: { authKind: 'oauth', oauthGrant: 'authorization_code', tokenHeader: 'X-Token' }, field: 'tokenHeader' },
      { config: { authKind: 'oauth', oauthGrant: 'authorization_code', headers: { Authorization: 'x' } }, field: 'headers' },
      { config: { authKind: 'oauth', oauthGrant: 'client_credentials', oauthClientId: 'svc' }, field: 'oauthIssuer' },
      { config: { authKind: 'oauth', oauthGrant: 'client_credentials', oauthIssuer: 'https://auth.example.com' }, field: 'oauthClientId' },
      { config: { authKind: 'oauth', oauthGrant: 'authorization_code', oauthIssuer: 'https://auth.example.com' }, field: 'oauthIssuer' },
      { config: { authKind: 'oauth', oauthGrant: 'client_credentials', oauthClientId: 'svc', oauthIssuer: 'http://auth.example.com' }, field: 'oauthIssuer' },
      { config: { authKind: 'oauth', oauthGrant: 'authorization_code', oauthClientId: 'a'.repeat(257) }, field: 'oauthClientId' },
      { config: { authKind: 'bearer' }, field: 'authKind', code: 'common.validation.isIn' },
    ];
    for (const { config, field, code } of cases) {
      const { service } = fixture(null);
      const call = service.create('p1', { serverId: 'docs', url: 'https://docs.example/mcp', ...config } as never);
      await expect(call).rejects.toMatchObject({ args: { field } });
      if (code) await expect(call).rejects.toThrow(code);
    }
  });

  it('does not add OAuth keys to a timeout-only patch of a static server', async () => {
    const { service, repository } = fixture(server());
    await service.update('p1', 'docs', { timeoutMs: 30_000 });
    const written = repository.patch.mock.calls[0]?.[2] as Record<string, unknown>;
    for (const field of ['oauthGrant', 'oauthClientId', 'oauthScope', 'oauthIssuer']) {
      expect(written).not.toHaveProperty(field);
    }
  });
});

describe('ProjectMcpService.update — OAuth invalidation', () => {
  it('resets the session and removes pending sign-ins transactionally for OAuth setting changes', async () => {
    const { service, repository, oauth } = fixture(server({
      authKind: 'oauth', oauthGrant: 'authorization_code', oauthClientId: 'old',
    }));
    await service.update('p1', 'docs', { oauthClientId: 'new' });
    expect(repository.patch).toHaveBeenCalledWith('p1', 'docs', expect.objectContaining({ approvedTools: {}, endpointChangedAt: expect.any(Date) }));
    expect(oauth.resetSession).toHaveBeenCalledWith('srv-1');
    expect(oauth.deletePendingForServer).toHaveBeenCalledWith('srv-1');
  });

  it('does not invalidate OAuth sign-in for a timeout-only patch', async () => {
    const { service, oauth } = fixture(server({ authKind: 'oauth', oauthGrant: 'authorization_code' }));
    await service.update('p1', 'docs', { timeoutMs: 30_000 });
    expect(oauth.resetSession).not.toHaveBeenCalled();
    expect(oauth.deletePendingForServer).not.toHaveBeenCalled();
  });

  it('projects OAuth session state while static servers have null status', async () => {
    const { service, repository, oauth } = fixture(server({ authKind: 'oauth', oauthGrant: 'authorization_code' }));
    oauth.findSessions.mockResolvedValue([{
      id: 'session', serverRowId: 'srv-1', status: 'connected', encryptedEntry: null,
      encryptedAccessToken: null, accessTokenFingerprint: null, accessTokenExpiresAt: null,
      lastError: null, connectedById: null, connectedAt: new Date('2026-12-01T00:00:00.000Z'),
      lastRefreshAt: null, lastAttemptAt: null, createdAt: new Date(), updatedAt: new Date(),
    }]);
    repository.listByProject.mockResolvedValue([server({ authKind: 'oauth', oauthGrant: 'authorization_code' })]);
    const [dto] = await service.list('p1');
    expect(dto?.oauthStatus).toEqual({ state: 'connected', connectedByName: null, connectedAt: '2026-12-01T00:00:00.000Z', lastError: null });
  });

  /**
   * Branch review M1: the status of a whole list is two queries, not one — or two — per server. A project at its
   * server quota used to cost up to 400 extra queries for one settings page; the batched reads make it constant.
   */
  it('M1: reads every OAuth server\'s session and connector name in one query each', async () => {
    const { service, repository, oauth } = fixture(null);
    const servers = Array.from({ length: 5 }, (_, index) =>
      server({ serverId: `docs-${index}`, id: `srv-${index}`, authKind: 'oauth', oauthGrant: 'authorization_code' }));
    const staticServer = server({ serverId: 'static', id: 'srv-static', authKind: 'static', oauthGrant: null });
    repository.listByProject.mockResolvedValue([...servers, staticServer]);
    oauth.findSessions.mockResolvedValue(servers.map((row, index) => ({
      id: `session-${index}`, serverRowId: row.id, status: 'connected' as const, encryptedEntry: null,
      encryptedAccessToken: null, accessTokenFingerprint: null, accessTokenExpiresAt: null,
      lastError: null, connectedById: 'user-1', connectedAt: null, lastRefreshAt: null, lastAttemptAt: null,
      createdAt: new Date(), updatedAt: new Date(),
    })));
    oauth.findConnectedByNames.mockResolvedValue(new Map([['user-1', 'Ada']]));

    const dtos = await service.list('p1');

    expect(oauth.findSession).not.toHaveBeenCalled();
    expect(oauth.findSessions).toHaveBeenCalledExactlyOnceWith(['srv-0', 'srv-1', 'srv-2', 'srv-3', 'srv-4']);
    expect(oauth.findConnectedByNames).toHaveBeenCalledExactlyOnceWith(['user-1']);
    expect(dtos.filter((dto) => dto.oauthStatus !== null)).toHaveLength(servers.length);
    expect(dtos[0]?.oauthStatus?.connectedByName).toBe('Ada');
    expect(dtos[servers.length]?.oauthStatus).toBeNull();
  });

  /** A project with no OAuth server queries no OAuth table at all. */
  it('M1: a list of static servers performs no OAuth read', async () => {
    const { service, repository, oauth } = fixture(null);
    repository.listByProject.mockResolvedValue([server({ authKind: 'static', oauthGrant: null })]);

    await service.list('p1');

    expect(oauth.findSessions).not.toHaveBeenCalled();
    expect(oauth.findConnectedByNames).not.toHaveBeenCalled();
  });
});

describe('ProjectMcpService.create — the project quota (review B8)', () => {
  it('inserts at one below the quota', async () => {
    const { service, repository } = fixture(null);
    repository.lockProjectAndCountServers.mockResolvedValue(PROJECT_MCP_SERVERS_MAX - 1);
    repository.findByServerId.mockResolvedValue(null);

    await service.create('p1', { serverId: 'docs', url: 'https://docs.example/mcp' });

    expect(repository.lockProjectAndCountServers).toHaveBeenCalledWith('p1');
    expect(repository.insert).toHaveBeenCalled();
  });

  it('refuses a create at the quota with a 409 and stores nothing', async () => {
    const { service, repository } = fixture(null);
    repository.lockProjectAndCountServers.mockResolvedValue(PROJECT_MCP_SERVERS_MAX);
    repository.findByServerId.mockResolvedValue(null);

    await expect(service.create('p1', { serverId: 'docs', url: 'https://docs.example/mcp' }))
      .rejects.toBeInstanceOf(ConflictAppException);
    expect(repository.insert).not.toHaveBeenCalled();
  });

  it('answers the duplicate 409 for a name the project already holds, at the quota too', async () => {
    const { service, repository } = fixture(server());
    repository.lockProjectAndCountServers.mockResolvedValue(PROJECT_MCP_SERVERS_MAX);
    repository.findByServerId.mockResolvedValue(server());

    await expect(service.create('p1', { serverId: 'docs', url: 'https://docs.example/mcp' }))
      .rejects.toThrow(/projects\.mcpServerDuplicate/);
    expect(repository.insert).not.toHaveBeenCalled();
  });

  // Review B8 (this round): the same locking read says whether there is a project to create under. A project
  // soft-deleted between the route's resolution and this write answers null, and the create is refused before the
  // duplicate pre-read and the insert — a soft-deleted parent still satisfies the foreign key.
  it('refuses a create under a project that is gone or soft-deleted, before reading for a duplicate', async () => {
    const { service, repository } = fixture(null);
    repository.lockProjectAndCountServers.mockResolvedValue(null);

    await expect(service.create('p1', { serverId: 'docs', url: 'https://docs.example/mcp' }))
      .rejects.toThrow(/projects\.404/);
    expect(repository.findByServerId).not.toHaveBeenCalled();
    expect(repository.insert).not.toHaveBeenCalled();
  });
});
