import { TicketRouteCommands } from './ticket-route.commands';
import { ApprovalEngineModule } from '../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../auth/auth-repository.module';
import { Module } from '@nestjs/common';
import { TicketsController } from './tickets.controller';
import { TicketsService } from './tickets.service';
import { TicketTransitionsService } from './state-machine/ticket-transitions.service';
import { TicketPrLinkRetrySubscriber } from './ticket-pr-link-retry.subscriber';
import { PrismaTicketsRepository } from './prisma-tickets.repository';
import { TICKET_REPOSITORY } from './domain/ticket.domain';
import { RagModule } from '../rag/rag.module';
import { WebhookModule } from '../webhook/webhook.module';
import { VcsModule } from '../vcs/vcs.module';
import { TicketLinksModule } from '../ticket-links/ticket-links.module';
import { EventsModule } from '../events/events.module';
import { OutboxModule } from '../outbox/outbox.module';
import { ProjectsModule } from '../projects/projects.module';
import { AuthModule } from '../auth/auth.module';
import { TicketHistoryReader } from './ticket-history';

@Module({
  imports: [ApprovalEngineModule, AuthRepositoryModule, AuthModule, RagModule, WebhookModule, VcsModule, TicketLinksModule, EventsModule, OutboxModule, ProjectsModule],
  controllers: [TicketsController],
  providers: [
    TicketRouteCommands,
    PrismaTicketsRepository,
    { provide: TICKET_REPOSITORY, useExisting: PrismaTicketsRepository },
    TicketsService,
    TicketHistoryReader,
    TicketTransitionsService,
    TicketPrLinkRetrySubscriber,
  ],
  exports: [TicketsService, TicketTransitionsService],
})
export class TicketsModule {}
