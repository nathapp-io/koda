import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { ProjectMcpServerDto } from './dto/project-mcp-server.dto';
import {
  PROJECT_MCP_REPOSITORY,
  hasProjectMcpToolSeparator,
  isReservedProjectMcpServerId,
  matchesProjectMcpServerIdPattern,
  type IProjectMcpServerRepository,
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
  ) {}

  /** The project's servers, ordered by `serverId` (the read route's answer). */
  async list(projectId: string): Promise<ProjectMcpServerDto[]> {
    const servers = await this.repository.listByProject(projectId);
    return servers.map((server) => ProjectMcpServerDto.from(server));
  }

  /**
   * Creates one server. The id rules answer a 400 that names the field, and the project's own
   * `@@unique([projectId, serverId])` answers a 409 — read from the database's violation, not from a
   * pre-read, so two creates racing each other still produce exactly one server.
   */
  async create(projectId: string, body: CreateProjectMcpServerBody): Promise<ProjectMcpServerDto> {
    this.assertServerId(body.serverId);
    const created = await this.audit.audited(
      async () => {
        try {
          return await this.repository.insert({
            projectId,
            serverId: body.serverId,
            url: body.url,
            ...(body.headers === undefined ? {} : { headers: body.headers }),
            ...(body.tokenHeader === undefined ? {} : { tokenHeader: body.tokenHeader }),
            ...(body.tokenScheme === undefined ? {} : { tokenScheme: body.tokenScheme }),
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
   */
  async update(projectId: string, serverId: string, patch: UpdateProjectMcpServerBody): Promise<ProjectMcpServerDto> {
    const updated = await this.audit.audited(
      async () => {
        const server = await this.repository.patch(projectId, serverId, patch);
        if (server === null) throw this.notFound();
        return server;
      },
      (server) => ({
        key: 'project.update', resourceType: 'project_mcp_server', resourceId: server.id, projectId,
        summary: `updated mcp server ${server.serverId}`,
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
  ): Promise<void> {
    const replaced = await this.repository.replacePendingTools(projectId, serverId, entries);
    if (!replaced) {
      this.logger.debug(`No project MCP server ${serverId} in project ${projectId}; the withheld tools changed nothing`);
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

  private duplicate(serverId: string): ConflictAppException {
    return new ConflictAppException({ field: 'serverId', property: 'serverId', serverId }, 'projects.mcpServerDuplicate');
  }

  private notFound(): NotFoundAppException {
    return new NotFoundAppException({}, 'projects.mcpServerNotFound');
  }
}
