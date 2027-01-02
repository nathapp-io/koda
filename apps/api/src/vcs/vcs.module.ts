import { VcsManualSync } from './vcs-manual-sync.service';
import { ApprovalEngineModule } from '../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../auth/auth-repository.module';
import { VcsRouteCommands } from './vcs-route.commands';
import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { VcsController } from './vcs.controller';
import { VcsWebhookController } from './vcs-webhook.controller';
import { VcsConnectionService } from './vcs-connection.service';
import { VcsSyncService } from './vcs-sync.service';
import { VcsWebhookService } from './vcs-webhook.service';
import { VcsPollingService } from './vcs-polling.service';
import { VcsPrSyncService } from './vcs-pr-sync.service';
import { VcsLinkExtractorService } from './vcs-link-extractor.service';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import { EventsModule } from '../events/events.module';
import { VcsTicketEventRecorder } from './vcs-ticket-event.recorder';
import { PrismaVcsRepository } from './prisma-vcs.repository';
import { VcsProjectDeletionListener } from './vcs-project-deletion.listener';
import { ProjectsModule } from '../projects/projects.module';
import { RagModule } from '../rag/rag.module';
import { VCS_REPOSITORY } from './domain/vcs.repository';
import { OutboxModule } from '../outbox/outbox.module';
import { WebhookSecurityModule } from '../webhook-security/webhook-security.module';
import { GitBrokerModule } from '../fleet/git-broker/git-broker.module';
import { VcsRepoImportController } from './vcs-repo-import.controller';
import { VcsRepoImportService } from './vcs-repo-import.service';

@Module({
  // US-003: the credential resolver picks a forge client per connection, so it injects the App client and
  // the repo credential store from GitBrokerModule. GitBrokerModule imports nothing from this module
  // (its providers only `import type` from `vcs/`), so the edge runs one way and needs no `forwardRef`.
  imports: [ApprovalEngineModule, AuthRepositoryModule, ScheduleModule.forRoot(), RagModule, OutboxModule, EventsModule, ProjectsModule, WebhookSecurityModule, GitBrokerModule],
  controllers: [VcsController, VcsWebhookController, VcsRepoImportController],
  providers: [
    VcsRouteCommands,
    VcsManualSync,
    VcsTicketEventRecorder,
    PrismaVcsRepository,
    { provide: VCS_REPOSITORY, useExisting: PrismaVcsRepository },
    VcsConnectionService,
    VcsSyncService,
    VcsWebhookService,
    VcsPollingService,
    VcsPrSyncService,
    VcsLinkExtractorService,
    VcsCredentialResolver,
    // US-006: the per-repo issue-import records.
    VcsRepoImportService,
    // Review P2 remainder (US-002): a soft-deleted project's VCS polling stops.
    VcsProjectDeletionListener,
  ],
  exports: [VCS_REPOSITORY, VcsConnectionService, VcsSyncService, VcsWebhookService, VcsPollingService, VcsPrSyncService, VcsLinkExtractorService, VcsCredentialResolver],
})
export class VcsModule {}
