import { Test } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { ThreadsController } from './threads.controller';
import { ThreadEventsController, ThreadEventsGuard } from './thread-events.controller';
import { ThreadsService } from './threads.service';
import { CHAT_THREAD_REPOSITORY } from './domain/chat-thread.domain';
import { CHAT_IMAGE_REPOSITORY } from './images/chat-image.repository';
import { PrismaChatImageRepository } from './images/prisma-chat-image.repository';
import { ProjectBriefService } from './project-brief.service';
import { ThreadsModule } from './threads.module';
import { ThreadRouteCommands } from './thread-route.commands';
import { WorkspaceThreadRouteCommands } from './workspace-thread-route.commands';
import { WorkspaceThreadsService } from './workspace-threads.service';
import { WorkspaceThreadsController } from './workspace-threads.controller';
import { WorkspaceThreadEventsController, WorkspaceThreadEventsGuard } from './workspace-thread-events.controller';
import { ThreadPrReviewListener } from './thread-pr-review.listener';
import { RunnerThreadWorktreeController } from './runner-thread-worktree.controller';
import { RunnerThreadWorktreeService } from './runner-thread-worktree.service';
import { ThreadWaitingListener } from './thread-waiting.listener';
import { ThreadWaitingSweeper } from './thread-waiting.sweeper';
import { PrDispatchAccessService } from '../reviews/pr-dispatch-access.service';
import { FleetTicketsService } from '../tickets/fleet-tickets.service';

/**
 * DI guard, as approval-store.module.spec.ts: a missing provider or an import cycle fails
 * `bun run test`. `moduleRef.get` is non-strict and resolves from the whole container, so this
 * catches an import cycle or a provider that is no longer declared at all, not one merely dropped
 * from `exports`. ThreadsModule imports ThreadStoreModule, which forwardRef-imports FleetJobsModule,
 * so the thread graph's cycle is resolved here too. US-002 adds ProjectBriefService, which reads the
 * repository context through GitBrokerModule's GitHubAppClient.
 */
describe('ThreadsModule', () => {
  it('compiles and resolves the controller, the service and the repository token', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [GlobalStubsModule, ThreadsModule] }).compile();
    try {
      expect(moduleRef.get(WorkspaceThreadsService)).toBeDefined();
      expect(moduleRef.get(WorkspaceThreadsController)).toBeDefined();
      expect(moduleRef.get(WorkspaceThreadEventsController)).toBeDefined();
      expect(moduleRef.get(WorkspaceThreadEventsGuard)).toBeDefined();
      expect(moduleRef.get(ThreadsController)).toBeDefined();
      // thread-grow-in-place US-009: the runner's open-worktree route is provided here, so the job-scoped route
      // resolves its service (and through it the job repository, the fence and the thread store).
      expect(moduleRef.get(RunnerThreadWorktreeController)).toBeInstanceOf(RunnerThreadWorktreeController);
      expect(moduleRef.get(RunnerThreadWorktreeService)).toBeInstanceOf(RunnerThreadWorktreeService);
      expect(moduleRef.get(ThreadEventsController)).toBeDefined();
      expect(moduleRef.get(ThreadEventsGuard)).toBeDefined();
      expect(moduleRef.get(ThreadsService)).toBeDefined();
      // ticket-spec-step US-001: ThreadsService's create-time ticket lookup. It resolves only because the module
      // imports FleetTicketsModule, which exports the service (FleetJobsModule does not re-export it).
      expect(moduleRef.get(FleetTicketsService)).toBeInstanceOf(FleetTicketsService);
      expect(moduleRef.get(ThreadRouteCommands)).toBeInstanceOf(ThreadRouteCommands);
      expect(moduleRef.get(WorkspaceThreadRouteCommands)).toBeInstanceOf(WorkspaceThreadRouteCommands);
      expect(moduleRef.get(CHAT_THREAD_REPOSITORY)).toBeDefined();
      expect(moduleRef.get(ProjectBriefService)).toBeInstanceOf(ProjectBriefService);
      expect(moduleRef.get(CHAT_IMAGE_REPOSITORY)).toBeInstanceOf(PrismaChatImageRepository);
      // thread-publish-pr US-005: the PR review listener and the access check it asks — resolvable only because
      // the module imports FleetReviewsModule and provides the listener itself.
      expect(moduleRef.get(ThreadPrReviewListener)).toBeInstanceOf(ThreadPrReviewListener);
      // thread-steer US-004: the waiting-turn listener is provided here, so the `THREAD_WAITING_CHECK` the ingest and
      // the terminal transition emit has a receiving end in the app's own container.
      expect(moduleRef.get(ThreadWaitingListener)).toBeInstanceOf(ThreadWaitingListener);
      // pre-release-fixes US-002: the bounded sweep of stranded waiting turns lives where its start does.
      expect(moduleRef.get(ThreadWaitingSweeper)).toBeInstanceOf(ThreadWaitingSweeper);
      expect(moduleRef.get(PrDispatchAccessService)).toBeInstanceOf(PrDispatchAccessService);
    } finally {
      await moduleRef.close();
    }
  });

  // thread-images US-003: the image repository is module-internal — the image service (US-004) is
  // provided here too, and no other module may read images through the repository.
  it('provides CHAT_IMAGE_REPOSITORY to its own module only and never exports it', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [GlobalStubsModule, ThreadsModule] }).compile();
    try {
      expect(() => moduleRef.get(CHAT_IMAGE_REPOSITORY, { strict: true })).toThrow();
      expect(moduleRef.select(ThreadsModule).get(CHAT_IMAGE_REPOSITORY, { strict: true })).toBe(
        moduleRef.select(ThreadsModule).get(PrismaChatImageRepository, { strict: true }),
      );

      const exported = (Reflect.getMetadata('exports', ThreadsModule) ?? []) as unknown[];
      expect(exported).not.toContain(CHAT_IMAGE_REPOSITORY);
      expect(exported).not.toContain(PrismaChatImageRepository);
    } finally {
      await moduleRef.close();
    }
  });
});
