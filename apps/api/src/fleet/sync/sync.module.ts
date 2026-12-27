import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ProjectMcpModule } from '../../projects/mcp/project-mcp.module';
import { ApprovalStoreModule } from '../approvals/approval-store.module';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { BudgetsModule } from '../budgets/budgets.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { FleetTicketsModule } from '../tickets/fleet-tickets.module';
import { ProviderCredentialsModule } from '../provider-credentials/provider-credentials.module';
import { SecretsCoreModule } from '../secrets/secrets-core.module';
import { ThreadStoreModule } from '../threads/thread-store.module';
import { CommandAckProcessor } from './command-ack.processor';
import { FenceService } from './fence.service';
import { FleetSweeper } from './fleet-sweeper';
import { JobReportProcessor } from './job-report.processor';
import { JobVariableGranter } from './job-variable.granter';
import { MaskedValueGranter } from './masked-value.granter';
import { PrAttributionService } from './pr-attribution.service';
import { RunnerSyncController } from './runner-sync.controller';
import { SyncService } from './sync.service';

@Module({
  imports: [PrismaModule, ApprovalStoreModule, FleetActivityModule, BudgetsModule, FleetJobsModule, GitBrokerModule, FleetTicketsModule, ThreadStoreModule, ProviderCredentialsModule, ProjectMcpModule, SecretsCoreModule],
  controllers: [RunnerSyncController],
  providers: [FenceService, JobReportProcessor, CommandAckProcessor, PrAttributionService, SyncService, JobVariableGranter, MaskedValueGranter, FleetSweeper],
  exports: [FenceService, FleetSweeper],
})
export class SyncModule {}
