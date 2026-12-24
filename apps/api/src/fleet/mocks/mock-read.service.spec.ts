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
    updatedAt: new Date(), versions: [], approvedVersion: null, approvedAt: null, approvedBy: null, targetRepoIds: [],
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

describe('MockReadService threadTurnOpen', () => {
  const summary = {
    id: 'm1', title: 'Inbox row', slug: 'inbox-row', status: 'ACTIVE', latestVersion: 1, threadId: 't1', ticketId: null,
    updatedAt: new Date(), versions: [], approvedVersion: null, approvedAt: null, approvedBy: null, targetRepoIds: [],
  };

  const setup = (open: boolean) => {
    const mocks = createMock<MocksService>();
    const comments = createMock<MockCommentsService>();
    const threads = createMock<ChatThreadRepository>();
    mocks.get.mockResolvedValue(summary);
    mocks.listForThread.mockResolvedValue([summary]);
    comments.counts.mockResolvedValue(new Map());
    threads.get.mockResolvedValue({ status: 'OPEN' } as never);
    threads.hasOpenMessage.mockResolvedValue(open);
    return { threads, reads: new MockReadService(mocks, comments, threads) };
  };

  it.each([true, false])('says %s as the thread has an open message or not', async (open) => {
    const { threads, reads } = setup(open);

    expect((await reads.get('p1', 'm1')).threadTurnOpen).toBe(open);
    expect(threads.hasOpenMessage).toHaveBeenCalledTimes(1);
    expect(threads.hasOpenMessage).toHaveBeenCalledWith('t1');
  });

  it('answers false for a list, without a read per mock', async () => {
    const { threads, reads } = setup(true);

    expect((await reads.listForThread('p1', 't1')).map((mock) => mock.threadTurnOpen)).toEqual([false]);
    expect(threads.hasOpenMessage).not.toHaveBeenCalled();
  });
});

describe('MockReadService.listForProject', () => {
  const updatedAt = new Date();
  const row = {
    id: 'm1', projectId: 'p1', threadId: 't1', ticketId: 'k1', title: 'Inbox row', slug: 'inbox-row', createdByType: 'USER',
    createdById: 'user-kl', status: 'ACTIVE', latestVersion: 3, updatedAt, approvedVersion: 2, approvedAt: updatedAt,
    approvedByType: 'USER', approvedById: 'user-kl', threadTitle: 'Inbox', ticketRef: 'WEB-7', targetRepoIds: [],
  };
  const other = { ...row, id: 'm2', ticketId: null, ticketRef: null, approvedVersion: null };

  it('presents the rows of the page, counting their open comments in one read', async () => {
    const mocks = createMock<MocksService>();
    const comments = createMock<MockCommentsService>();
    mocks.listForProject.mockResolvedValue({ rows: [row, other], total: 12 });
    comments.counts.mockResolvedValue(new Map([['m1', { open: 4, unsent: 1 }]]));
    const reads = new MockReadService(mocks, comments, createMock<ChatThreadRepository>());

    const list = await reads.listForProject('p1', { filter: { status: 'ALL' }, page: 3, limit: 5 });

    expect(mocks.listForProject).toHaveBeenCalledWith('p1', { status: 'ALL' }, 10, 5);
    expect(comments.counts).toHaveBeenCalledTimes(1);
    expect(comments.counts).toHaveBeenCalledWith('p1', ['m1', 'm2']);
    const item = {
      id: 'm1', title: 'Inbox row', slug: 'inbox-row', status: 'ACTIVE', latestVersion: 3, approvedVersion: 2,
      threadId: 't1', threadTitle: 'Inbox', ticketId: 'k1', ticketRef: 'WEB-7', openComments: 4, updatedAt,
    };
    expect(list).toStrictEqual({
      items: [item, { ...item, id: 'm2', approvedVersion: null, ticketId: null, ticketRef: null, openComments: 0 }],
      total: 12, page: 3, limit: 5,
    });
  });
});
