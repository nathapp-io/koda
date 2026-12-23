import { Injectable, OnModuleInit } from '@nestjs/common';
import { MOCK_SEND_ID_PREFIX } from '../threads/reserved-client-message-ids';
import { ThreadMessageCreatedHooks } from '../threads/thread-message-created-hooks';
import { MockCommentsService } from './mock-comments.service';

/** A held send is delivered when its message is created, which may be long after the send: its comments are marked then. */
@Injectable()
export class MockCommentDeliveredHook implements OnModuleInit {
  constructor(
    private readonly hooks: ThreadMessageCreatedHooks,
    private readonly comments: MockCommentsService,
  ) {}

  onModuleInit(): void {
    this.hooks.register(async (message) => {
      if (!message.clientMessageId.startsWith(MOCK_SEND_ID_PREFIX)) return;
      await this.comments.markDelivered(message);
    });
  }
}
