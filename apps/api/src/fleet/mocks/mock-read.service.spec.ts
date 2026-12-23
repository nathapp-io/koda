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

describe('MockReadService approval', () => {
  const summary = {
    id: 'm1', title: 'Inbox row', slug: 'inbox-row', status: 'ACTIVE', latestVersion: 1, threadId: 't1', ticketId: null,
    updatedAt: new Date(), versions: [], approvedVersion: null, approvedAt: null, approvedBy: null,
  };
  const approvedAt = new Date();
  const approved = { ...summary, id: 'm2', approvedVersion: 1, approvedAt, approvedBy: { type: 'USER' as const, id: 'user-kl' } };

  const setup = (names: Map<string, string>) => {
    const mocks = createMock<MocksService>();
    const comments = createMock<MockCommentsService>();
    const threads = createMock<ChatThreadRepository>();
    comments.principalNames.mockResolvedValue(names);
    comments.counts.mockResolvedValue(new Map());
    threads.get.mockResolvedValue({ status: 'OPEN' } as never);
    return { mocks, comments, reads: new MockReadService(mocks, comments, threads) };
  };

  it('names the approver with the lookup the comments use, once for a whole list', async () => {
    const { mocks, comments, reads } = setup(new Map([['user-kl', 'KL']]));
    mocks.listForThread.mockResolvedValue([summary, approved]);

    const [plain, marked] = await reads.listForThread('p1', 't1');

    expect(plain).toMatchObject({ approvedVersion: null, approvedAt: null, approvedBy: null });
    expect(marked).toMatchObject({ approvedVersion: 1, approvedAt, approvedBy: { type: 'USER', id: 'user-kl', name: 'KL' } });
    expect(comments.principalNames).toHaveBeenCalledTimes(1);
    expect(comments.principalNames).toHaveBeenCalledWith(['user-kl']);
  });

  it('answers Unknown for an approver that no longer exists', async () => {
    const { mocks, reads } = setup(new Map());
    mocks.get.mockResolvedValue(approved);

    expect((await reads.get('p1', 'm2')).approvedBy).toEqual({ type: 'USER', id: 'user-kl', name: 'Unknown' });
  });
});
