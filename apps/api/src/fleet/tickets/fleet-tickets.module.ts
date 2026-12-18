import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { TicketFleetJobRouteCommands } from './ticket-fleet-job-route.commands';
import { EventsModule } from '../../events/events.module';
import { TicketsModule } from '../../tickets/tickets.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { VcsModule } from '../../vcs/vcs.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { FleetJobTicketEffects } from './fleet-job-ticket.effects';
import { FleetTicketEventRecorder } from './fleet-ticket-event.recorder';
import { FleetTicketsService } from './fleet-tickets.service';
import { PrismaFleetTicketsRepository } from './prisma-fleet-tickets.repository';
import { TicketFleetJobsController } from './ticket-fleet-jobs.controller';

/**
 * Fleet C9 (spec docs/superpowers/specs/2026-10-06-fleet-c9-ticket-work-products-design.md).
 * S5b US-005: the merge hook emits `KNOWLEDGE_REPO_MERGED` on the global `EventEmitter2` (1c-c-D11); this
 * module never imports `KnowledgeModule`.
 *
 * worktree-cleanup US-002: `FleetPrStateRefresher` also reads thread worktree PRs (`ThreadStoreModule`) and
 * emits the merge hook, so it is provided by `FleetPrStateModule`, which imports this module — this module
 * stays free of the thread store, so the FleetJobs -> FleetTickets edge gains no cycle.
 */
@Module({
  imports: [ApprovalEngineModule, AuthRepositoryModule, PrismaModule, TicketsModule, EventsModule, ProjectAccessModule, VcsModule, GitBrokerModule],
  controllers: [TicketFleetJobsController],
  providers: [TicketFleetJobRouteCommands, PrismaFleetTicketsRepository, FleetTicketsService, FleetTicketEventRecorder, FleetJobTicketEffects],
  exports: [PrismaFleetTicketsRepository, FleetTicketsService, FleetJobTicketEffects],
})
export class FleetTicketsModule {}
