import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { LiveModule } from '../../live/live.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { ArtifactStoreModule } from '../artifacts/artifact-store.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { SyncModule } from '../sync/sync.module';
import { ThreadMessageCreatedHooksModule } from '../threads/thread-message-created-hooks';
import { ThreadStoreModule } from '../threads/thread-store.module';
import { ThreadUndeliveredHooksModule } from '../threads/thread-undelivered-hooks';
import { MockApprovalController } from './mock-approval.controller';
import { MockCommentDeliveredHook } from './mock-comment-delivered.hook';
import { MOCK_COMMENT_REPOSITORY } from './mock-comment.repository';
import { MockCommentSendService } from './mock-comment-send.service';
import { MockCommentUnsendHook } from './mock-comment-unsend.hook';
import { MockCommentsController } from './mock-comments.controller';
import { MockCommentsService } from './mock-comments.service';
import { MockContentController } from './mock-content.controller';
import { MockManageController } from './mock-manage.controller';
import { MockManageService } from './mock-manage.service';
import { MockReadService } from './mock-read.service';
import { MockRouteCommands } from './mock-route.commands';
import { MOCK_REPOSITORY } from './mock.repository';
import { MocksController } from './mocks.controller';
import { MocksService } from './mocks.service';
import { PrismaMockCommentRepository } from './prisma-mock-comment.repository';
import { PrismaMockRepository } from './prisma-mock.repository';
import { RunnerThreadMocksController } from './runner-thread-mocks.controller';
import { RunnerThreadMocksService } from './runner-thread-mocks.service';
import { WorkspaceMockCommentsController } from './workspace-mock-comments.controller';
import { WorkspaceMockDoor } from './workspace-mock-door';
import { WorkspaceMockManageController } from './workspace-mock-manage.controller';
import { WorkspaceMocksController } from './workspace-mocks.controller';

/** Versioned HTML mocks. The agent tools and HTTP routes consume `MocksService`; the routes go through `MockReadService`. */
@Module({
  imports: [PrismaModule, LiveModule, ArtifactStoreModule, ThreadStoreModule, ProjectAccessModule, ApprovalEngineModule, AuthRepositoryModule, ThreadUndeliveredHooksModule, ThreadMessageCreatedHooksModule, FleetJobsModule, SyncModule],
  controllers: [MocksController, MockContentController, MockCommentsController, MockApprovalController, MockManageController, RunnerThreadMocksController, WorkspaceMocksController, WorkspaceMockCommentsController, WorkspaceMockManageController],
  providers: [
    PrismaMockRepository,
    { provide: MOCK_REPOSITORY, useExisting: PrismaMockRepository },
    PrismaMockCommentRepository,
    { provide: MOCK_COMMENT_REPOSITORY, useExisting: PrismaMockCommentRepository },
    MocksService,
    MockReadService,
    MockManageService,
    MockRouteCommands,
    MockCommentsService,
    MockCommentSendService,
    MockCommentUnsendHook,
    MockCommentDeliveredHook,
    RunnerThreadMocksService,
    WorkspaceMockDoor,
  ],
  exports: [MocksService, MockCommentsService, MockManageService],
})
export class MocksModule {}
