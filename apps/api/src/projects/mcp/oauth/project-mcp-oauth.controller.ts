import { Controller, Delete, HttpCode, HttpStatus, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Principal } from '@nathapp/nestjs-auth';
import type { KodaPrincipal } from '../../../auth/principal/koda-principal.types';
import { EMAIL_CFG, type IEmailConfig } from '../../../config/email.config';
import { CurrentProject } from '../../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../../projects/project-membership.guard';
import type { ProjectContext } from '../../../projects/project-context';
import { Requires } from '../../../permissions/requires.decorator';
import { RequiresGuard } from '../../../permissions/requires.guard';
import { ProjectMcpOAuthService } from './project-mcp-oauth.service';

/** The Connect answer: the authorization server URL the browser is sent to. */
export class ProjectMcpOAuthConnectDto {
  @ApiProperty({
    description: 'The authorization server URL the browser navigates to next',
    example: 'https://auth.example.com/authorize?response_type=code&client_id=koda&state=xyz',
  })
  declare authorizationUrl: string;

  static from(answer: { authorizationUrl: string }): ProjectMcpOAuthConnectDto {
    return { authorizationUrl: answer.authorizationUrl };
  }
}

/**
 * thread-mcp US-007 — a project MCP server's OAuth sign-in, beginning with Connect.
 *
 * Connect is `project.mcp.connect` behind `ProjectMembershipGuard, RequiresGuard` and deliberately not
 * approval-gated: it changes no project setting, and the key is not approvable (the catalog lists it in
 * `NON_APPROVABLE_KEYS`). It begins one browser flow and answers where to send the browser; the callback and
 * Disconnect that change what koda holds are the later stories' routes.
 *
 * `webPublicUrl` comes from `EMAIL_CFG`, not the environment: it is the configured address the sign-in
 * returns to, and the route is where that configuration is read.
 */
@ApiTags('projects')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@Controller('projects/:slug/mcp-servers')
export class ProjectMcpOAuthController {
  constructor(
    private readonly oauth: ProjectMcpOAuthService,
    @Inject(EMAIL_CFG) private readonly email: Pick<IEmailConfig, 'webPublicUrl'>,
  ) {}

  @Post(':serverId/oauth/connect')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('project.mcp.connect')
  @ApiOperation({ summary: 'Begin an OAuth sign-in for a project MCP server (project.mcp.connect)' })
  @ApiParam({ name: 'serverId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: 200, type: ProjectMcpOAuthConnectDto })
  @ApiResponse({ status: 403, description: 'project.mcp.connect is missing' })
  @ApiResponse({ status: 404, description: 'projects.mcpServerNotFound' })
  @ApiResponse({ status: 503, description: 'projects.mcpOAuthWebUrlMissing' })
  async connect(
    @Param('serverId') serverId: string,
    @Principal() principal: KodaPrincipal,
    @CurrentProject() ctx: ProjectContext,
  ) {
    const answer = await this.oauth.connect({
      projectId: ctx.project.id,
      serverId,
      startedById: principal.id,
      webPublicUrl: this.email.webPublicUrl,
    });
    return JsonResponse.Ok(ProjectMcpOAuthConnectDto.from(answer));
  }

  @Delete(':serverId/oauth')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('project.mcp.connect')
  @ApiOperation({ summary: 'Disconnect OAuth for a project MCP server (project.mcp.connect)' })
  @ApiParam({ name: 'serverId', required: true, schema: { type: 'string' } })
  @ApiResponse({ status: HttpStatus.NO_CONTENT, description: 'OAuth state disconnected' })
  @ApiResponse({ status: HttpStatus.FORBIDDEN, description: 'project.mcp.connect is missing' })
  @ApiResponse({ status: HttpStatus.NOT_FOUND, description: 'projects.mcpServerNotFound' })
  async disconnect(@Param('serverId') serverId: string, @CurrentProject() ctx: ProjectContext): Promise<void> {
    await this.oauth.disconnect(ctx.project.id, serverId);
  }
}
