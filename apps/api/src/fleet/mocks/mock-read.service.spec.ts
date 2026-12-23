import { createMock } from '@golevelup/ts-vitest';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MockCommentsService, type CommentView } from './mock-comments.service';
import { MockReadService } from './mock-read.service';
import type { MocksService } from './mocks.service';

describe('MockReadService.presentComment', () => {
  it('names an assistant author and resolver by the person the assistant acted for', async () => {
    const comments = createMock<MockCommentsService>();
    comments.principalNames.mockResolvedValue(new Map([['user-kl', 'KL']]));
    const reads = new MockReadService(createMock<MocksService>(), comments, createMock<ChatThreadRepository>());
    const assistant = { type: 'ASSISTANT', id: 'user-kl' } as const;
    const view: CommentView = {
      id: 'c1', mockId: 'm1', version: 1, parentId: null, author: assistant, body: 'Done', anchor: null,
      resolvedAt: new Date(), resolvedBy: assistant, sentAt: null, pendingSend: false, createdAt: new Date(), editedAt: null,
      deleted: false, replies: [],
    };

    const presented = await reads.presentComment(view);

    expect(presented.author).toEqual({ type: 'ASSISTANT', id: 'user-kl', name: 'KL' });
    expect(presented.resolvedBy).toEqual({ type: 'ASSISTANT', id: 'user-kl', name: 'KL' });
  });
});
