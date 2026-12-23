import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { ThreadUndeliveredHooks } from '../threads/thread-undelivered-hooks';
import { MockCommentsService } from './mock-comments.service';

/** A comment is sent only if the agent can still get its message: a discarded or errored one gives its comments back. */
@Injectable()
export class MockCommentUnsendHook implements OnModuleInit {
  constructor(
    private readonly hooks: ThreadUndeliveredHooks,
    private readonly comments: MockCommentsService,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'threadGate'>,
  ) {}

  onModuleInit(): void {
    this.hooks.register((threadId, messageIds) => this.unsend(threadId, messageIds));
  }

  /**
   * The thread row lock first: a send marks under it, so its mark is either visible here or written after this
   * transaction commits, when it reads the message's new status. Not every producer holds the lock already.
   */
  private async unsend(threadId: string, messageIds: readonly string[]): Promise<void> {
    await this.threads.threadGate(threadId, { lock: true });
    for (const messageId of messageIds) await this.comments.unmarkForMessage(messageId);
  }
}
