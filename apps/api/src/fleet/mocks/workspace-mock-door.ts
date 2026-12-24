import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MockCommentsService } from './mock-comments.service';
import { MockReadService } from './mock-read.service';
import { MockException } from './mock.exception';
import type { MockScope } from './mock-scope';

export type WorkspaceMockScope = Extract<MockScope, { kind: 'workspace' }>;

/**
 * mock-workspace-threads: what every route under `threads/:id/mocks` passes before it does anything, whatever keys the
 * caller holds. The caller created the WORKSPACE thread `:id`, the mock belongs to that thread, and the comment is on
 * that mock; anything else answers as an id that names nothing. The workspace scope alone would reach every workspace
 * thread of the caller, so the thread is compared here.
 */
@Injectable()
export class WorkspaceMockDoor {
  constructor(
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'get'>,
    private readonly reads: MockReadService,
    private readonly comments: MockCommentsService,
  ) {}

  /** The rule of `WorkspaceThreadsService.requireOwnedThread`. */
  async thread(userId: string, threadId: string): Promise<WorkspaceMockScope> {
    const scope: WorkspaceMockScope = { kind: 'workspace', userId };
    if (!(await this.threads.get(scope, threadId))) throw new NotFoundAppException({}, 'threads.notFound');
    return scope;
  }

  async mock(userId: string, threadId: string, mockId: string): Promise<WorkspaceMockScope> {
    const scope = await this.thread(userId, threadId);
    const { mock } = await this.reads.requireVisible(scope, mockId);
    if (mock.threadId !== threadId) throw new MockException(404, 'mocks.notFound');
    return scope;
  }

  async comment(userId: string, threadId: string, mockId: string, commentId: string): Promise<WorkspaceMockScope> {
    const scope = await this.mock(userId, threadId, mockId);
    await this.comments.requireOnMock(mockId, commentId);
    return scope;
  }
}
