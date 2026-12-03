import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import { ApproveProjectMcpToolsDto, CreateProjectMcpServerDto, UpdateProjectMcpServerDto } from './dto/project-mcp-server.dto';
import { ProjectMcpService } from './project-mcp.service';

/**
 * thread-mcp US-003: the approval command of each project MCP server write.
 *
 * All three writes hold `project.update`, so each registers its own variant: the registry keys a command
 * by `(key, variant)`, and an approval frozen for one write can never run another. The route hands its
 * body over as `{ server }` / `{ patch }`, so the command owns the body's validation and the input the
 * gate freezes is the same parsed value the engine re-parses when it executes.
 *
 * `create` also runs the server id rules before a request is opened: an id no rule admits is a 400, and
 * opening an approval for a write that cannot run would fill the inbox with a call certain to fail.
 */
export const PROJECT_MCP_ROUTE_VARIANTS = {
  create: 'rest:project-mcp-servers.create',
  update: 'rest:project-mcp-servers.update',
  delete: 'rest:project-mcp-servers.delete',
  approve: 'rest:project-mcp-servers.approve',
} as const;

@Injectable()
export class ProjectMcpRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly servers: ProjectMcpService,
    private readonly loader: ActorPrincipalLoader,
  ) {}

  onModuleInit(): void {
    this.commands.register(
      routeCommand<{ slug: string; projectId: string; server: CreateProjectMcpServerDto }, Awaited<ReturnType<ProjectMcpService['create']>>>({
        key: 'project.update', variant: PROJECT_MCP_ROUTE_VARIANTS.create,
        parse: (input) => {
          const route = parseRouteInput(input, ['slug', 'projectId']);
          const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
          const server = parseBody(CreateProjectMcpServerDto, value['server'] ?? {});
          this.servers.assertServerId(server.serverId);
          return { ...route, server };
        },
        run: (_principal, input) => this.servers.create(input.projectId, input.server),
        toResult: (result) => result,
      }, this.loader),
    );

    this.commands.register(
      routeCommand<{ slug: string; projectId: string; serverId: string; patch: UpdateProjectMcpServerDto }, Awaited<ReturnType<ProjectMcpService['update']>>>({
        key: 'project.update', variant: PROJECT_MCP_ROUTE_VARIANTS.update,
        parse: (input) => {
          const route = parseRouteInput(input, ['slug', 'projectId', 'serverId']);
          const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
          return { ...route, patch: parseBody(UpdateProjectMcpServerDto, value['patch'] ?? {}) };
        },
        run: (_principal, input) => this.servers.update(input.projectId, input.serverId, input.patch),
        toResult: (result) => result,
      }, this.loader),
    );

    this.commands.register(
      routeCommand<{ slug: string; projectId: string; serverId: string; approval: ApproveProjectMcpToolsDto; endpointChangedAt: string | null }, Awaited<ReturnType<ProjectMcpService['approve']>>>({
        key: 'project.update', variant: PROJECT_MCP_ROUTE_VARIANTS.approve,
        parse: (input) => {
          const route = parseRouteInput(input, ['slug', 'projectId', 'serverId']);
          const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
          const approval = parseBody(ApproveProjectMcpToolsDto, value['approval'] ?? {});
          this.servers.assertApproval(approval);
          return { ...route, approval, endpointChangedAt: endpointMarkerOf(value['endpointChangedAt']) };
        },
        run: (_principal, input) => this.servers.approve(input.projectId, input.serverId, input.approval, input.endpointChangedAt),
        toResult: (result) => result,
      }, this.loader),
    );

    this.commands.register(
      routeCommand<{ slug: string; projectId: string; serverId: string }, null>({
        key: 'project.update', variant: PROJECT_MCP_ROUTE_VARIANTS.delete,
        parse: (input) => parseRouteInput(input, ['slug', 'projectId', 'serverId']),
        run: async (_principal, input) => {
          await this.servers.remove(input.projectId, input.serverId);
          return null;
        },
      }, this.loader),
    );
  }
}

/**
 * Pre-release review R6: the endpoint marker frozen with an approval — an ISO time, or null for a server whose
 * endpoint never changed. Anything else is refused, so a malformed frozen input cannot match by accident.
 */
function endpointMarkerOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value;
  throw new ValidationAppException({ field: 'endpointChangedAt', property: 'endpointChangedAt' }, 'projects.mcpApprovalInvalid');
}
