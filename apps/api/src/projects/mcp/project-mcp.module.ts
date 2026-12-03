import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { TwoFactorModule } from '../../auth/two-factor/two-factor.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { PrismaProjectMcpRepository } from './prisma-project-mcp.repository';
import { PROJECT_MCP_REPOSITORY } from './project-mcp.domain';
import { ProjectMcpRouteCommands } from './project-mcp-route.commands';
import { ProjectMcpServersController } from './project-mcp-servers.controller';
import { ProjectMcpService } from './project-mcp.service';

/**
 * thread-mcp US-003: a project's HTTP MCP servers.
 *
 * The service is the public face — it is the only export — and the repository stays module-private
 * behind {@link PROJECT_MCP_REPOSITORY} (`.nax/rules/api-data.md`). `ProjectAccessModule` brings the
 * project gate the routes run, `ApprovalEngineModule` the gate and the registry the three writes
 * register their commands on, and `AuthRepositoryModule` the principal loader those commands execute as.
 */
@Module({
  imports: [ApprovalEngineModule, AuthRepositoryModule, PrismaModule, ProjectAccessModule, TwoFactorModule],
  controllers: [ProjectMcpServersController],
  providers: [
    PrismaProjectMcpRepository,
    { provide: PROJECT_MCP_REPOSITORY, useExisting: PrismaProjectMcpRepository },
    ProjectMcpService,
    ProjectMcpRouteCommands,
  ],
  exports: [ProjectMcpService],
})
export class ProjectMcpModule {}
