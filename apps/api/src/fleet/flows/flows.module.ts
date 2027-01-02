import { Module, type OnModuleInit } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { AuditLogModule } from '../../audit/audit-log.module';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { FleetReposModule } from '../repos/fleet-repos.module';
import { ThreadsModule } from '../threads/threads.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { PrismaFleetFlowRepository } from './prisma-fleet-flow.repository';
import { FLEET_FLOW_REPOSITORY } from './domain/fleet-flow.domain';
import { FleetFlowStartCommand } from './fleet-flow-start.command';
import { FleetFlowBundleCommand } from './fleet-flow-bundle.command';
import { FleetFlowsService } from './fleet-flows.service';
import { FleetFlowBundleService } from './fleet-flow-bundle.service';
import { FleetFlowPublishListener } from './fleet-flow-publish.listener';
import { ThreadPreApprovalController } from './thread-preapproval.controller';
import { ThreadFlowsController } from './thread-flows.controller';
import { ThreadFlowBundlesController } from './thread-flow-bundles.controller';
import { FlowRouteCommands } from './flow-route.commands';
import { FleetFlowsController } from './fleet-flows.controller';
import { ProjectFlowsController } from './project-flows.controller';
import { FleetFlowOverviewService } from './fleet-flow-overview.service';
import { ProjectFlowOverviewController } from './project-flow-overview.controller';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { ProjectsModule } from '../../projects/projects.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { FleetReviewsModule } from '../reviews/fleet-reviews.module';
import { FleetRulingsModule } from '../rulings/fleet-rulings.module';
import { FLEET_FLOW_STEP_REPOSITORY } from './domain/fleet-flow-step.domain';
import { PrismaFleetFlowStepRepository } from './prisma-fleet-flow-step.repository';
import { FleetFlowAdvanceService } from './fleet-flow-advance.service';
import { FleetFlowCallsService } from './fleet-flow-calls.service';
import { FlowRetryFactsService } from './flow-retry-facts.service';
import { FlowRetryService } from './flow-retry.service';
import { FlowRepoReadiness } from './flow-repo-readiness.service';
import { FlowMockRefsService } from './flow-mock-refs.service';
import { FlowTicketActorService } from './flow-ticket-actor.service';
import { FleetFlowTicker } from './fleet-flow.ticker';
import { OutboxModule } from '../../outbox/outbox.module';
import { FleetTicketsModule } from '../tickets/fleet-tickets.module';
import { TicketsModule } from '../../tickets/tickets.module';
import { FleetFlowStopTicketSubscriber } from './fleet-flow-stop-ticket.subscriber';

@Module({
  controllers: [ThreadPreApprovalController, ThreadFlowsController, ThreadFlowBundlesController, FleetFlowsController, ProjectFlowsController, ProjectFlowOverviewController],
  // ThreadsModule owns the thread-entry guards (`lockForFlow`); FleetReposModule owns the repo row lock
  // the nax entry serialises on; ApprovalEngineModule owns the ask both entries open.
  imports: [ApprovalEngineModule, AuthRepositoryModule, AuditLogModule, FleetActivityModule, FleetReposModule, GitBrokerModule, ProjectsModule, ProjectAccessModule, ThreadsModule, PrismaModule, FleetJobsModule, FleetReviewsModule, FleetRulingsModule, OutboxModule, FleetTicketsModule, TicketsModule],
  providers: [
    PrismaFleetFlowRepository,
    { provide: FLEET_FLOW_REPOSITORY, useExisting: PrismaFleetFlowRepository },
    FleetFlowStartCommand,
    FleetFlowBundleCommand,
    FlowRouteCommands,
    FleetFlowsService,
    FleetFlowBundleService,
    FleetFlowOverviewService,
    FleetFlowPublishListener,
    PrismaFleetFlowStepRepository,
    { provide: FLEET_FLOW_STEP_REPOSITORY, useExisting: PrismaFleetFlowStepRepository },
    FleetFlowAdvanceService,
    FleetFlowCallsService,
    FlowMockRefsService,
    FlowTicketActorService,
    FlowRepoReadiness,
    FlowRetryFactsService,
    FlowRetryService,
    FleetFlowTicker,
    FleetFlowStopTicketSubscriber,
  ],
  exports: [FleetFlowsService, FleetFlowBundleService, FlowRepoReadiness],
})
export class FlowsModule implements OnModuleInit {
  constructor(private readonly registry: ApprovalCommandRegistry, private readonly start: FleetFlowStartCommand) {}

  onModuleInit(): void {
    if (!this.registry.get(this.start.key)) this.registry.register(this.start);
  }
}
