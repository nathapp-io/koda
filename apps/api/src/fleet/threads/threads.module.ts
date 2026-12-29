import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { ThreadRouteCommands } from './thread-route.commands';
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { LiveModule } from '../../live/live.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { SkillsModule } from '../../skills/skills.module';
import { FleetReposModule } from '../repos/fleet-repos.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { ThreadStoreModule } from './thread-store.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { FleetTicketsModule } from '../tickets/fleet-tickets.module';
import { ThreadsController } from './threads.controller';
import { ThreadEventsController, ThreadEventsGuard } from './thread-events.controller';
import { ProjectBriefService } from './project-brief.service';
import { ThreadsService } from './threads.service';
import { ProjectsModule } from '../../projects/projects.module';
import { WorkspaceThreadsService } from './workspace-threads.service';
import { WorkspaceThreadRouteCommands } from './workspace-thread-route.commands';
import { WorkspaceThreadsController } from './workspace-threads.controller';
import { WorkspaceThreadEventsController, WorkspaceThreadEventsGuard } from './workspace-thread-events.controller';
import { CHAT_IMAGE_REPOSITORY } from './images/chat-image.repository';
import { PrismaChatImageRepository } from './images/prisma-chat-image.repository';
import { ThreadImagesController } from './images/thread-images.controller';
import { ThreadImageReadController } from './images/thread-image-read.controller';
import { ThreadImagesService } from './images/thread-images.service';
import { ArtifactStoreModule } from '../artifacts/artifact-store.module';
import { RunnerThreadImagesController } from './images/runner-thread-images.controller';
import { RunnerThreadWorktreeController } from './runner-thread-worktree.controller';
import { RunnerThreadWorktreeService } from './runner-thread-worktree.service';
import { RunnerThreadSpecVersionController } from './runner-thread-spec-version.controller';
import { RunnerThreadSpecVersionService } from './runner-thread-spec-version.service';
import { ThreadSpecVersionsController } from './thread-spec-versions.controller';
import { ThreadSpecVersionsService } from './thread-spec-versions.service';
import { THREAD_SPEC_VERSION_REPOSITORY } from './domain/thread-spec-version.domain';
import { PrismaThreadSpecVersionRepository } from './prisma-thread-spec-version.repository';
import { SyncModule } from '../sync/sync.module';
import { ThreadImageRetentionProcessor } from './images/thread-image-retention.processor';
import { FleetReviewsModule } from '../reviews/fleet-reviews.module';
import { ThreadPrReviewListener } from './thread-pr-review.listener';
import { ThreadWaitingListener } from './thread-waiting.listener';
import { ThreadWaitingSweeper } from './thread-waiting.sweeper';

@Module({
  // GitBrokerModule exports GitHubAppClient, which ProjectBriefService reads the repository context with (1c-D3).
  // FleetReviewsModule (thread-publish-pr US-005) exports the dispatch access check the PR review listener asks.
  // FleetTicketsModule (ticket-spec-step US-001) exports the create-time ticket lookup; FleetJobsModule does not
  // re-export FleetTicketsService, and FleetTicketsModule does not import this module, so no cycle is added.
  imports: [ApprovalEngineModule, AuthRepositoryModule, ProjectsModule, ProjectAccessModule, SkillsModule, FleetReposModule, ThreadStoreModule, FleetJobsModule, GitBrokerModule, AuthModule, LiveModule, ArtifactStoreModule, SyncModule, FleetReviewsModule, FleetTicketsModule],
  controllers: [WorkspaceThreadsController, WorkspaceThreadEventsController, ThreadsController, ThreadEventsController, ThreadImagesController, ThreadImageReadController, RunnerThreadImagesController, RunnerThreadWorktreeController, RunnerThreadSpecVersionController, ThreadSpecVersionsController],
  // CHAT_IMAGE_REPOSITORY is module-internal on purpose: the image service (US-004) is provided here too,
  // and no other module may read images through the repository (`api-data.md`). ThreadImageRetentionProcessor
  // is US-010's nightly purge; ArtifactStoreModule is imported for it (and for the upload service) so the
  // images work never depends on a story that ships a controller.
  providers: [ThreadRouteCommands, WorkspaceThreadRouteCommands, WorkspaceThreadsService, WorkspaceThreadEventsGuard, ThreadsService, ThreadEventsGuard, ProjectBriefService, PrismaChatImageRepository, { provide: CHAT_IMAGE_REPOSITORY, useExisting: PrismaChatImageRepository }, ThreadImagesService, ThreadImageRetentionProcessor, RunnerThreadWorktreeService, PrismaThreadSpecVersionRepository, { provide: THREAD_SPEC_VERSION_REPOSITORY, useExisting: PrismaThreadSpecVersionRepository }, RunnerThreadSpecVersionService, ThreadSpecVersionsService, ThreadPrReviewListener, ThreadWaitingListener, ThreadWaitingSweeper],
  // `ThreadSpecVersionsService` is read by missions started from a thread's spec (missions-from-web US-002).
  exports: [ThreadsService, ThreadSpecVersionsService],
})
export class ThreadsModule {}
