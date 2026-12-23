import { ThreadMessageCreatedHooks } from '../threads/thread-message-created-hooks';
import { MockCommentDeliveredHook } from './mock-comment-delivered.hook';
import type { MockCommentsService } from './mock-comments.service';

const created = { threadId: 'thread-1', messageId: 'message-1' };

function world() {
  const markDelivered = vi.fn(async () => 2);
  const hooks = new ThreadMessageCreatedHooks();
  new MockCommentDeliveredHook(hooks, { markDelivered } as unknown as MockCommentsService).onModuleInit();
  return { hooks, markDelivered };
}

describe('MockCommentDeliveredHook', () => {
  it('marks the comments that wait on the id of a mock send as sent with that message', async () => {
    const { hooks, markDelivered } = world();

    await hooks.run({ ...created, clientMessageId: 'mock-send-abc' });

    expect(markDelivered.mock.calls).toEqual([[
      { threadId: 'thread-1', messageId: 'message-1', clientMessageId: 'mock-send-abc' },
    ]]);
  });

  it('makes no query for any other message', async () => {
    const { hooks, markDelivered } = world();

    await hooks.run({ ...created, clientMessageId: 'c1f3a0-mock-send-' });

    expect(markDelivered).not.toHaveBeenCalled();
  });
});
