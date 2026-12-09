import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { TwoFactorModule } from '../../auth/two-factor/two-factor.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { ProviderCredentialsModule } from '../../fleet/provider-credentials/provider-credentials.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { PrismaProjectMcpRepository } from './prisma-project-mcp.repository';
import { PROJECT_MCP_OAUTH_REPOSITORY, PROJECT_MCP_REPOSITORY } from './project-mcp.domain';
import { ProjectMcpRouteCommands } from './project-mcp-route.commands';
import { ProjectMcpServersController } from './project-mcp-servers.controller';
import { ProjectMcpService } from './project-mcp.service';
import { PrismaProjectMcpOAuthRepository } from './oauth/prisma-project-mcp-oauth.repository';
import { McpOAuthCallbackController } from './oauth/mcp-oauth-callback.controller';
import { ProjectMcpOAuthController } from './oauth/project-mcp-oauth.controller';
import { ProjectMcpOAuthService } from './oauth/project-mcp-oauth.service';
import { ProjectMcpOAuthTokens } from './oauth/project-mcp-oauth-tokens';

/**
 * thread-mcp US-003: a project's HTTP MCP servers.
 *
 * The domain and token services are the public face; both repositories stay module-private behind
 * {@link PROJECT_MCP_REPOSITORY} and, from thread-mcp US-002, {@link PROJECT_MCP_OAUTH_REPOSITORY}
 * (`.nax/rules/api-data.md`). `ProjectAccessModule` brings the project gate the routes run,
 * `ApprovalEngineModule` the gate and the registry the three writes register their commands on, and
 * `AuthRepositoryModule` the principal loader those commands execute as.
 *
 * `ProviderCredentialsModule` is here for its `ProviderCredentialsService`: the OAuth tables hold sealed
 * values only, so the OAuth services this module gains seal and open through the vault rather than the
 * master key. It brings no controller of its own into this module's routing.
 *
 * thread-mcp US-007 adds the second controller, `ProjectMcpOAuthController`, on the same
 * `projects/:slug/mcp-servers` prefix: Connect begins a sign-in, and the callback and Disconnect that
 * complete or undo it are the later stories' routes. thread-mcp US-009 adds the third,
 * `McpOAuthCallbackController`, on its own `mcp-oauth` prefix — the browser's return leg is not project-scoped
 * in its URL, because the state it redeems is what names the project. `ProjectMcpOAuthService` is provided but
 * not exported. `ProjectMcpOAuthTokens` is exported for runner sync's on-demand OAuth refresh.
 */
@Module({
  imports: [
    ApprovalEngineModule,
    AuthRepositoryModule,
    PrismaModule,
    ProjectAccessModule,
    ProviderCredentialsModule,
    TwoFactorModule,
  ],
  controllers: [ProjectMcpServersController, ProjectMcpOAuthController, McpOAuthCallbackController],
  providers: [
    PrismaProjectMcpRepository,
    { provide: PROJECT_MCP_REPOSITORY, useExisting: PrismaProjectMcpRepository },
    PrismaProjectMcpOAuthRepository,
    { provide: PROJECT_MCP_OAUTH_REPOSITORY, useExisting: PrismaProjectMcpOAuthRepository },
    ProjectMcpService,
    ProjectMcpOAuthService,
    ProjectMcpOAuthTokens,
    ProjectMcpRouteCommands,
  ],
  exports: [ProjectMcpService, ProjectMcpOAuthTokens],
})
export class ProjectMcpModule {}
