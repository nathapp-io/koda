import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { CurrentProject } from '../../projects/current-project.decorator';
import type { ProjectContext } from '../../projects/project-context';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { ApproveProjectMcpToolsDto, CreateProjectMcpServerDto, ProjectMcpServerDto, UpdateProjectMcpServerDto } from './dto/project-mcp-server.dto';
import { PROJECT_MCP_ROUTE_VARIANTS } from './project-mcp-route.commands';
import { ProjectMcpService } from './project-mcp.service';

/**
 * thread-mcp US-003: a project's HTTP MCP servers, guarded like the fleet schedule routes.
 *
 * The read is `project.read`; the three writes are `project.update` behind the approval gate, and each
 * registers its own command variant, so an approval frozen for one write can never run another. No new
 * permission key is introduced: a project admin who may change the project's settings may connect an
 * MCP server to it, and the allowlist that constrains the endpoint is the instance security story's.
 *
 * `ProjectMembershipGuard, RequiresGuard` are declared in one `@UseGuards` per route, so membership is
 * resolved before the key check and each runs exactly once.
 */
@ApiTags('projects')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@Controller('projects/:slug/mcp-servers')
export class ProjectMcpServersController {
  constructor(
    private readonly servers: ProjectMcpService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  @Get()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('project.read')
  @ApiOperation({ summary: 'List the project\'s MCP servers, ordered by serverId (project.read)' })
  @ApiResponse({ status: 200, type: [ProjectMcpServerDto] })
  @ApiResponse({ status: 403, description: 'project.read is missing' })
  async list(@CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.servers.list(ctx.project.id));
  }

  @Post()
  @HttpCode(201)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('project.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Connect an MCP server to the project (project.update)' })
  @ApiResponse({ status: 201, type: ProjectMcpServerDto })
  @ApiResponse({ status: 400, description: 'projects.mcpServerIdInvalid or projects.mcpServerIdReserved' })
  @ApiResponse({ status: 403, description: 'project.update is missing' })
  @ApiResponse({ status: 409, description: 'projects.mcpServerDuplicate: the project already has that serverId' })
  async create(@Body() dto: CreateProjectMcpServerDto, @CurrentProject() ctx: ProjectContext) {
    const outcome = await this.routeGate.run<ProjectMcpServerDto>({
      key: 'project.update', variant: PROJECT_MCP_ROUTE_VARIANTS.create, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, server: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Patch(':serverId')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('project.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Change an MCP server\'s configuration (project.update)' })
  @ApiParam({ name: 'serverId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 200, type: ProjectMcpServerDto })
  @ApiResponse({ status: 400, description: 'A field the patch may not carry (serverId), or an invalid value' })
  @ApiResponse({ status: 403, description: 'project.update is missing' })
  @ApiResponse({ status: 404, description: 'projects.mcpServerNotFound' })
  async update(
    @Param('serverId') serverId: string,
    @Body() dto: UpdateProjectMcpServerDto,
    @CurrentProject() ctx: ProjectContext,
  ) {
    const outcome = await this.routeGate.run<ProjectMcpServerDto>({
      key: 'project.update', variant: PROJECT_MCP_ROUTE_VARIANTS.update, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, serverId, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':serverId/approve')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('project.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Approve MCP tools by their input-schema hash (project.update)' })
  @ApiParam({ name: 'serverId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 200, type: ProjectMcpServerDto })
  @ApiResponse({ status: 400, description: 'Invalid tool hash, tool count or readOnly name' })
  @ApiResponse({ status: 403, description: 'project.update is missing' })
  @ApiResponse({ status: 404, description: 'projects.mcpServerNotFound' })
  async approve(
    @Param('serverId') serverId: string,
    @Body() dto: ApproveProjectMcpToolsDto,
    @CurrentProject() ctx: ProjectContext,
  ) {
    const outcome = await this.routeGate.run<ProjectMcpServerDto>({
      key: 'project.update', variant: PROJECT_MCP_ROUTE_VARIANTS.approve, projectId: ctx.project.id,
      // Pre-release review R6: the endpoint this approval is asked for, frozen with it.
      input: {
        slug: ctx.project.slug, projectId: ctx.project.id, serverId, approval: dto,
        endpointChangedAt: await this.servers.endpointMarker(ctx.project.id, serverId),
      },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Delete(':serverId')
  @HttpCode(204)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('project.update')
  @ApprovalGated()
  @ApiOperation({ summary: 'Remove an MCP server from the project (project.update)' })
  @ApiParam({ name: 'serverId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 204, description: 'Removed' })
  @ApiResponse({ status: 403, description: 'project.update is missing' })
  @ApiResponse({ status: 404, description: 'projects.mcpServerNotFound' })
  async remove(@Param('serverId') serverId: string, @CurrentProject() ctx: ProjectContext): Promise<void> {
    const outcome = await this.routeGate.run<null>({
      key: 'project.update', variant: PROJECT_MCP_ROUTE_VARIANTS.delete,
      projectId: ctx.project.id, input: { slug: ctx.project.slug, projectId: ctx.project.id, serverId },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return undefined;
  }
}
