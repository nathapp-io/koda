import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { InstanceSecurityService } from '../../auth/two-factor/instance-security.service';
import { assertProjectMcpUrl } from './mcp-url-rule';
import { ApproveProjectMcpToolsDto, ProjectMcpServerDto } from './dto/project-mcp-server.dto';
import {
  PROJECT_MCP_REPOSITORY,
  PROJECT_MCP_OAUTH_REPOSITORY,
  PROJECT_MCP_SERVERS_MAX,
  hasProjectMcpToolSeparator,
  MCP_TOOL_PIN_RE,
  isProjectMcpTransport,
  isReservedProjectMcpServerId,
  matchesProjectMcpServerIdPattern,
  type IProjectMcpServerRepository,
  type IProjectMcpOAuthRepository,
  type NewProjectMcpServer,
  type PendingMcpToolEntry,
  type ProjectMcpServerPatch,
} from './project-mcp.domain';

/** The create write a route hands over: the body the DTO validated, for the project the route pinned. */
export type CreateProjectMcpServerBody = Omit<NewProjectMcpServer, 'projectId'>;

/** The patch a route hands over; `serverId` is not one of the fields. */
export type UpdateProjectMcpServerBody = Omit<ProjectMcpServerPatch, 'serverId'>;

/**
 * thread-mcp US-003: the project MCP servers.
 *
 * The module's public face, and the only provider it exports. Every mutation is one audited
 * transaction (`.nax/rules/api-data.md`: the row and its audit entry commit or roll back together), and
 * every read and write is scoped to the project the route pinned, so one project can never see or
 * change another's servers — the 404 for a foreign name is the same 404 as for a missing one.
 *
 * {@link replacePendingTools} is the seam the later ingest story uses: it takes the withheld tool
 * discoveries of one session and replaces that server's `pendingTools`. A server that no longer exists
 * ends quietly, because the caller's input is a runner's line, not a request.
 */
@Injectable()
export class ProjectMcpService {
  private readonly logger = new Logger(ProjectMcpService.name);

  constructor(
    @Inject(PROJECT_MCP_REPOSITORY) private readonly repository: IProjectMcpServerRepository,
    private readonly audit: AuditRecorder,
    private readonly instanceSecurity: InstanceSecurityService,
    @Inject(PROJECT_MCP_OAUTH_REPOSITORY) private readonly oauthRepository: IProjectMcpOAuthRepository,
  ) {}

  /**
   * The project's servers, ordered by `serverId` (the read route's answer).
   *
   * Branch review M1: the OAuth status of every OAuth server is read in two queries for the whole list — one for
   * the sessions, one for the connectors' names — never one or two per server. With the project's server quota
   * that is the difference between a constant read and up to 400 extra queries for one settings page.
   */
  async list(projectId: string): Promise<ProjectMcpServerDto[]> {
    const servers = await this.repository.listByProject(projectId);
    const dtos = servers.map((server) => ProjectMcpServerDto.from(server));
    const oauth = servers.filter((server) => server.authKind === 'oauth');
    if (oauth.length === 0) return dtos;

    const sessions = new Map(
      (await this.oauthRepository.findSessions(oauth.map((server) => server.id)))
        .map((session) => [session.serverRowId, session]),
    );
    const connectorIds = [...new Set(
      [...sessions.values()].flatMap((session) => session.connectedById === null ? [] : [session.connectedById]),
    )];
    const names = await this.oauthRepository.findConnectedByNames(connectorIds);

    for (const [index, server] of servers.entries()) {
      if (server.authKind !== 'oauth') continue;
      const session = sessions.get(server.id);
      const dto = dtos[index];
      if (dto === undefined) continue;
      dto.oauthStatus = {
        state: session?.status ?? 'not_connected',
        connectedByName: session?.connectedById === null || session?.connectedById === undefined
          ? null
          : names.get(session.connectedById) ?? null,
        connectedAt: session?.connectedAt?.toISOString() ?? null,
        lastError: session?.lastError ?? null,
      };
    }
    return dtos;
  }

  /**
   * Creates one server. The id rules answer a 400 that names the field, and the project's own
   * `@@unique([projectId, serverId])` answers a 409 for a name the project already holds — the route reads for that
   * name first, under the project's row lock, and the database's violation stays the backstop.
   *
   * The project row is locked before the count is read (review B8): a project holds at most
   * {@link PROJECT_MCP_SERVERS_MAX} servers, so the settings list never truncates one away and placement
   * never leaves an enabled server out of a thread. That lock is also what makes the duplicate pre-read safe:
   * two creates take turns, so the second one sees the row the first inserted and answers 409, never two rows.
   *
   * The same lock decides that there is a project to create under (review B8): a project soft-deleted between the
   * route's resolution and this write has no row for the lock, and the create is refused as a 404 — a soft-deleted
   * parent still satisfies the foreign key, so the insert would otherwise succeed unseen.
   */
  async create(projectId: string, body: CreateProjectMcpServerBody): Promise<ProjectMcpServerDto> {
    this.assertServerId(body.serverId);
    this.assertTransport(body.transport);
    await this.assertConfiguration(body.url, body);
    const created = await this.audit.audited(
      async () => {
        const count = await this.repository.lockProjectAndCountServers(projectId);
        if (count === null) throw this.projectNotFound();
        if ((await this.repository.findByServerId(projectId, body.serverId)) !== null) throw this.duplicate(body.serverId);
        if (count >= PROJECT_MCP_SERVERS_MAX) throw this.limitReached();
        try {
          return await this.repository.insert({
            projectId,
            serverId: body.serverId,
            url: body.url,
            ...(body.headers === undefined ? {} : { headers: body.headers }),
            ...(body.tokenHeader === undefined ? {} : { tokenHeader: body.tokenHeader }),
            authKind: body.authKind ?? 'static',
            oauthGrant: (body.authKind ?? 'static') === 'static' ? null : body.oauthGrant ?? null,
            oauthClientId: (body.authKind ?? 'static') === 'static' ? null : body.oauthClientId ?? null,
            oauthScope: (body.authKind ?? 'static') === 'static' ? null : body.oauthScope ?? null,
            oauthIssuer: (body.authKind ?? 'static') === 'static' ? null : body.oauthIssuer ?? null,
            ...(body.tokenScheme === undefined ? {} : { tokenScheme: body.tokenScheme }),
            ...(body.transport === undefined ? {} : { transport: body.transport }),
            ...(body.allowedTools === undefined ? {} : { allowedTools: body.allowedTools }),
            ...(body.timeoutMs === undefined ? {} : { timeoutMs: body.timeoutMs }),
            ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
            ...(body.instructions === undefined ? {} : { instructions: body.instructions }),
          });
        } catch (error) {
          if (isUniqueViolation(error, 'serverId')) throw this.duplicate(body.serverId);
          throw error;
        }
      },
      (server) => ({
        key: 'project.update', resourceType: 'project_mcp_server', resourceId: server.id, projectId,
        summary: `created mcp server ${server.serverId}`,
      }),
    );
    return ProjectMcpServerDto.from(created);
  }

  /**
   * Changes the fields the body names. `serverId` comes from the path and never changes, and the tool
   * approval state is not a patch field: the approve route and the ingest own it.
   *
   * Review B2: the row is read under `SELECT … FOR UPDATE` inside the audited transaction, and the
   * configuration check, the endpoint comparison, the invalidation and the write all happen on that locked
   * row. A PATCH that resends the endpoint it read therefore cannot restore an endpoint another request
   * already replaced, and it cannot keep approvals that belong to the other endpoint. Concurrent edits that
   * each look valid against a stale snapshot — a header that collides with a token header another request
   * just set — are refused against the state the write sees.
   */
  async update(projectId: string, serverId: string, patch: UpdateProjectMcpServerBody): Promise<ProjectMcpServerDto> {
    this.assertTransport(patch.transport);
    const updated = await this.audit.audited(
      async () => {
        const current = await this.repository.lockByServerId(projectId, serverId);
        if (current === null) throw this.notFound();
        const effective = { ...current, ...patch };
        await this.assertConfiguration(effective.url, effective);
        const persistedInput: ProjectMcpServerPatch = effective.authKind === 'static' &&
          (patch.authKind === 'static' || patch.oauthGrant !== undefined || patch.oauthClientId !== undefined || patch.oauthScope !== undefined || patch.oauthIssuer !== undefined)
          ? { ...patch, oauthGrant: null, oauthClientId: null, oauthScope: null, oauthIssuer: null }
          : patch;
        const endpointChanged = (patch.url !== undefined && patch.url !== current.url) ||
          (patch.authKind !== undefined && patch.authKind !== current.authKind) ||
          (patch.oauthGrant !== undefined && patch.oauthGrant !== current.oauthGrant) ||
          (patch.oauthClientId !== undefined && patch.oauthClientId !== current.oauthClientId) ||
          (patch.oauthScope !== undefined && patch.oauthScope !== current.oauthScope) ||
          (patch.oauthIssuer !== undefined && patch.oauthIssuer !== current.oauthIssuer) ||
          (patch.headers !== undefined && !sameHeaders(patch.headers, current.headers)) ||
          (patch.tokenHeader !== undefined && patch.tokenHeader !== current.tokenHeader) ||
          (patch.tokenScheme !== undefined && patch.tokenScheme !== current.tokenScheme) ||
          (patch.transport !== undefined && patch.transport !== current.transport);
        const persistedPatch: ProjectMcpServerPatch = endpointChanged
          ? { ...persistedInput, approvedTools: {}, readOnlyTools: [], pendingTools: [], endpointChangedAt: new Date() }
          : persistedInput;
        const server = await this.repository.patch(projectId, serverId, persistedPatch);
        if (server === null) throw this.notFound();
        if (endpointChanged) {
          await this.oauthRepository.resetSession(current.id);
          await this.oauthRepository.deletePendingForServer(current.id);
        }
        return server;
      },
      (server) => ({
        key: 'project.update', resourceType: 'project_mcp_server', resourceId: server.id, projectId,
        summary: `updated mcp server ${server.serverId}`,
      }),
    );
    return ProjectMcpServerDto.from(updated);
  }

  /** Validates the approval invariants shared by HTTP and replay-safe route-command parsing. */
  assertApproval(body: ApproveProjectMcpToolsDto): void {
    if (body.tools.length > 200 || body.tools.some(({ schemaHash }) => !MCP_TOOL_PIN_RE.test(schemaHash))) {
      throw new ValidationAppException({ field: 'tools', property: 'tools' }, 'projects.mcpApprovalInvalid');
    }
    const names = new Set(body.tools.map(({ name }) => name));
    if (body.readOnly.some((name) => !names.has(name))) {
      throw new ValidationAppException({ field: 'readOnly', property: 'readOnly' }, 'projects.mcpApprovalInvalid');
    }
  }

  /**
   * Pre-release review R6: the server's endpoint marker (`endpointChangedAt`, ISO, or null when never changed)
   * as the approve route captures it when the approval is asked for. 404 when the project has no such server.
   */
  async endpointMarker(projectId: string, serverId: string): Promise<string | null> {
    const server = await this.repository.findByServerId(projectId, serverId);
    if (server === null) throw this.notFound();
    return server.endpointChangedAt?.toISOString() ?? null;
  }

  /**
   * Replaces approvals and read-only flags, removing a pending discovery only when its own pin was approved.
   *
   * Pre-release review R6: `endpointMarker` is the marker captured when the approval was asked for. An
   * approval gated for review can run long after; if the endpoint changed meanwhile, the hashes were judged
   * for another server and are refused (409) rather than installed on the new endpoint.
   */
  async approve(
    projectId: string,
    serverId: string,
    body: ApproveProjectMcpToolsDto,
    endpointMarker: string | null,
  ): Promise<ProjectMcpServerDto> {
    this.assertApproval(body);
    const approvedTools = Object.fromEntries(body.tools.map(({ name, schemaHash }) => [name, schemaHash]));
    const expected = endpointMarker === null ? null : new Date(endpointMarker);
    const updated = await this.audit.audited(
      async () => {
        const server = await this.repository.approveTools(projectId, serverId, approvedTools, body.readOnly, expected);
        if (server !== null) return server;
        if ((await this.repository.findByServerId(projectId, serverId)) === null) throw this.notFound();
        throw new ConflictAppException({ field: 'serverId', property: 'serverId', serverId }, 'projects.mcpEndpointChanged');
      },
      (server) => ({
        key: 'project.update', resourceType: 'project_mcp_server', resourceId: server.id, projectId,
        summary: `approved ${Object.keys(approvedTools).length} tools for mcp server ${server.serverId}`,
      }),
    );
    return ProjectMcpServerDto.from(updated);
  }

  /** Removes one server. A name the project does not have is a 404, as is another project's. */
  async remove(projectId: string, serverId: string): Promise<void> {
    await this.audit.audited(
      async () => {
        const current = await this.repository.findByServerId(projectId, serverId);
        if (current === null || !(await this.repository.remove(projectId, serverId))) throw this.notFound();
        return current;
      },
      (server) => ({
        key: 'project.update', resourceType: 'project_mcp_server', resourceId: server.id, projectId,
        summary: `deleted mcp server ${server.serverId}`,
      }),
    );
  }

  /**
   * The ingest seam (US-008): replaces one server's `pendingTools` with the entries this session
   * withheld. Nothing is merged — a session's listing is the whole answer — and a project without that
   * server changes nothing. Untrusted input never creates a row, so this records no audit entry of its
   * own: the ingest's system scope owns the write.
   */
  async replacePendingTools(
    projectId: string,
    serverId: string,
    entries: readonly PendingMcpToolEntry[],
    configuredAt: Date | null,
  ): Promise<void> {
    const replaced = await this.repository.replacePendingTools(projectId, serverId, entries, configuredAt);
    if (!replaced) {
      this.logger.debug(
        `No project MCP server ${serverId} in project ${projectId} for this session (absent, or its endpoint changed since); the withheld tools changed nothing`,
      );
    }
  }

  /**
   * The `serverId` rules (spec §"API: project MCP servers"): the grammar, no tool-name separator, and
   * not one of the ids koda's own providers keep. Both answers are a 400 that names the field, so a
   * client can tell which rule it broke.
   *
   * Public because a route command runs it before it opens an approval request: the command re-parses
   * the frozen body without the HTTP pipe, and both paths must refuse the same ids.
   */
  assertServerId(serverId: string): void {
    const field = { field: 'serverId', property: 'serverId', serverId };
    if (!matchesProjectMcpServerIdPattern(serverId) || hasProjectMcpToolSeparator(serverId)) {
      throw new ValidationAppException(field, 'projects.mcpServerIdInvalid');
    }
    if (isReservedProjectMcpServerId(serverId)) {
      throw new ValidationAppException(field, 'projects.mcpServerIdReserved');
    }
  }

  /**
   * thread-mcp US-002: the transport rule, enforced on the service as well as on the DTO.
   *
   * A body reaches {@link create} and {@link update} from the HTTP pipe, which runs the DTO, and from a replay
   * path that re-parses a frozen body through the same DTO — but the service is the last gate either way, and a
   * value the column would store must be one the assign projection can read. The answer is the DTO's own 400,
   * naming the field, so both paths refuse identically.
   *
   * `undefined` is admitted: an absent transport is the column default, never a value.
   */
  private assertTransport(transport: unknown): void {
    if (transport === undefined || isProjectMcpTransport(transport)) return;
    throw new ValidationAppException({ field: 'transport', property: 'transport' }, 'common.validation.isIn');
  }

  private async assertConfiguration(
    url: string,
    config: {
      headers?: unknown;
      tokenHeader?: unknown;
      tokenScheme?: unknown;
      allowedTools?: unknown;
      timeoutMs?: unknown;
      instructions?: unknown;
      authKind?: unknown;
      oauthGrant?: unknown;
      oauthClientId?: unknown;
      oauthScope?: unknown;
      oauthIssuer?: unknown;
    },
  ): Promise<void> {
    assertProjectMcpUrl(url, await this.instanceSecurity.mcpPrivateHosts());
    const fail = (field: string): never => {
      throw new ValidationAppException({ field, property: field }, 'projects.mcpConfigurationInvalid');
    };
    if (config.authKind !== undefined && config.authKind !== 'static' && config.authKind !== 'oauth') {
      throw new ValidationAppException({ field: 'authKind', property: 'authKind' }, 'common.validation.isIn');
    }
    const authKind = config.authKind ?? 'static';
    const headerName = /^[A-Za-z0-9-]{1,64}$/;
    const headers = config.headers === undefined ? {} : config.headers;
    if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) fail('headers');
    const entries = Object.entries(headers as Record<string, unknown>);
    if (entries.length > 10) fail('headers');
    for (const [name, value] of entries) {
      if (!headerName.test(name) || typeof value !== 'string' || value.length > 1024) fail('headers');
      if (config.tokenHeader != null && name.toLowerCase() === String(config.tokenHeader).toLowerCase()) fail('headers');
    }
    if (config.tokenHeader != null && (typeof config.tokenHeader !== 'string' || !headerName.test(config.tokenHeader))) {
      fail('tokenHeader');
    }
    if (config.tokenScheme !== undefined && config.tokenScheme !== 'bearer' && config.tokenScheme !== 'raw') fail('tokenScheme');
    if (config.allowedTools != null && (!Array.isArray(config.allowedTools) || config.allowedTools.length > 100 ||
      config.allowedTools.some((name) => typeof name !== 'string' || name.length < 1 || name.length > 128))) fail('allowedTools');
    if (config.timeoutMs !== undefined && (!Number.isInteger(config.timeoutMs) || Number(config.timeoutMs) < 1000 || Number(config.timeoutMs) > 600000)) fail('timeoutMs');
    if (config.instructions != null && (typeof config.instructions !== 'string' || config.instructions.length > 2000)) fail('instructions');
    if (authKind === 'oauth') {
      if (config.oauthGrant !== 'authorization_code' && config.oauthGrant !== 'client_credentials') fail('oauthGrant');
      if (config.tokenHeader != null) fail('tokenHeader');
      if (entries.some(([name]) => name.toLowerCase() === 'authorization')) fail('headers');
      if (config.oauthGrant === 'client_credentials') {
        if (typeof config.oauthClientId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(config.oauthClientId)) fail('oauthClientId');
        if (typeof config.oauthIssuer !== 'string') fail('oauthIssuer');
      } else if (config.oauthIssuer != null) fail('oauthIssuer');
      if (config.oauthClientId != null && (typeof config.oauthClientId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(config.oauthClientId))) fail('oauthClientId');
      if (config.oauthScope != null && (typeof config.oauthScope !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(config.oauthScope))) fail('oauthScope');
      if (config.oauthIssuer != null) {
        if (typeof config.oauthIssuer !== 'string' || config.oauthIssuer.length > 2048) fail('oauthIssuer');
        try { if (new URL(config.oauthIssuer as string).protocol !== 'https:') fail('oauthIssuer'); } catch { fail('oauthIssuer'); }
      }
    }
  }

  private duplicate(serverId: string): ConflictAppException {
    return new ConflictAppException({ field: 'serverId', property: 'serverId', serverId }, 'projects.mcpServerDuplicate');
  }

  /** The project already holds {@link PROJECT_MCP_SERVERS_MAX} servers: the settings list is the whole inventory. */
  private limitReached(): ConflictAppException {
    return new ConflictAppException({ field: 'serverId', property: 'serverId', limit: PROJECT_MCP_SERVERS_MAX }, 'projects.mcpServerLimitReached');
  }

  private notFound(): NotFoundAppException {
    return new NotFoundAppException({}, 'projects.mcpServerNotFound');
  }

  /**
   * The project the create was resolved under is gone (review B8): the settings route's own guard would answer
   * this for a project it could not resolve, so a delete that lands mid-request answers the same 404.
   */
  private projectNotFound(): NotFoundAppException {
    return new NotFoundAppException({}, 'projects');
  }
}

/**
 * Whether a patch's headers are the ones the row already carries.
 *
 * The mapping builds a header record with no prototype; a JSON body's object has `Object.prototype`. A
 * `node:util` deep compare of the two is unequal on the prototype alone, so an unchanged `headers` would
 * read as an endpoint change and clear the server's approvals (review B2). The comparison is on the entries
 * alone: order and prototype of a header set mean nothing.
 */
function sameHeaders(next: Record<string, string>, current: Record<string, string>): boolean {
  const keys = Object.keys(next);
  if (keys.length !== Object.keys(current).length) return false;
  return keys.every((key) => Object.hasOwn(current, key) && current[key] === next[key]);
}
