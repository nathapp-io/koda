import { ThreadEventBus } from '../../live/thread-event-bus';
import { mockPermissionService } from '../../common/test-helpers/global-stubs.module';
import { PrismaChatThreadRepository } from './prisma-chat-thread.repository';

describe('thread cost estimate mapping', () => {
  it('maps a null database estimate to null in the thread record', () => {
    const repo = new PrismaChatThreadRepository(
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, { threadsEnabled: true } as never, {} as never, new ThreadEventBus(), mockPermissionService,
    );
    const mapThread = (repo as unknown as { mapThread: (row: object, activeJob: null, options: { mockSetSha256: null }) => { estimatedCostUsd?: string | null } }).mapThread.bind(repo);
    const row = {
      mode: 'read', id: 'T', kind: 'REPO', projectId: 'P', repoId: null, baseRef: null, feature: null,
      title: 'test', createdById: 'U', createdByType: 'USER', runnerId: null, backend: {}, status: 'ACTIVE', archivedAt: null,
      skills: [], maxCostUsd: { toString: () => '5' }, costUsd: { toString: () => '0' }, estimatedCostUsd: null,
      tokens: null, specPath: null, pendingQuestion: null, pendingApprovals: null, session: null, todos: null,
      lastActivityAt: new Date(), createdAt: new Date(), writtenPaths: [], publishedSha: null, specPublished: false,
      preApproval: null, lastWrite: null, prUrl: null, prNumber: null, prError: null, prReviewJobId: null, prReviewError: null,
      // thread-grow-in-place US-002: a row read without `THREAD_WITH_WORKTREES` maps to no worktrees.
      worktrees: [],
    };

    expect(mapThread(row, null, { mockSetSha256: null }).estimatedCostUsd).toBeNull();
  });
});
