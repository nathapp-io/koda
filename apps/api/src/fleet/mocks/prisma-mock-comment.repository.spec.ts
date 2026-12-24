import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { PrismaMockCommentRepository } from './prisma-mock-comment.repository';

describe('PrismaMockCommentRepository.unmarkForMessages', () => {
  const updateMany = vi.fn().mockResolvedValue({ count: 3 });
  const repo = new PrismaMockCommentRepository(
    { client: { mockComment: { updateMany } } } as unknown as PrismaService<PrismaClient>,
  );

  beforeEach(() => updateMany.mockClear());

  it('unmarks every message of the list with one statement and answers the total', async () => {
    expect(await repo.unmarkForMessages(['message-1', 'message-2'])).toBe(3);

    expect(updateMany.mock.calls).toEqual([[{
      where: { sentMessageId: { in: ['message-1', 'message-2'] } },
      data: { sentAt: null, sentMessageId: null, pendingSendId: null, sendSeq: { increment: 1 } },
    }]]);
  });

  it('makes no query for an empty list', async () => {
    expect(await repo.unmarkForMessages([])).toBe(0);

    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe('PrismaMockCommentRepository held sends', () => {
  const updateMany = vi.fn().mockResolvedValue({ count: 2 });
  const count = vi.fn().mockResolvedValue(1);
  const repo = new PrismaMockCommentRepository(
    { client: { mockComment: { updateMany, count } } } as unknown as PrismaService<PrismaClient>,
  );
  const at = new Date('2026-01-01T00:00:00Z');

  beforeEach(() => updateMany.mockClear());

  it('returns a sent or held top-level comment to unsent with one statement', async () => {
    await repo.returnToUnsent('comment-1', { type: 'USER', id: 'user-kl' });

    expect(updateMany.mock.calls).toEqual([[{
      where: { id: 'comment-1', parentId: null, OR: [{ sentAt: { not: null } }, { pendingSendId: { not: null } }] },
      data: {
        sentAt: null, sentMessageId: null, pendingSendId: null, sendSeq: { increment: 1 },
        unsentByType: 'USER', unsentById: 'user-kl',
      },
    }]]);
  });

  it('records the held send on the named comments that are not sent', async () => {
    await repo.markPending(['comment-1', 'comment-2'], 'mock-send-abc');

    expect(updateMany.mock.calls).toEqual([[{
      where: { id: { in: ['comment-1', 'comment-2'] }, sentAt: null },
      data: { pendingSendId: 'mock-send-abc' },
    }]]);
  });

  it('marks what waits on a send, in that thread only, with one statement', async () => {
    expect(await repo.markDelivered({ threadId: 'thread-1', messageId: 'message-1', clientMessageId: 'mock-send-abc' }, at)).toBe(2);

    expect(updateMany.mock.calls).toEqual([[{
      where: { pendingSendId: 'mock-send-abc', sentAt: null, mock: { threadId: 'thread-1' } },
      data: { sentAt: at, sentMessageId: 'message-1', pendingSendId: null, unsentByType: null, unsentById: null },
    }]]);
  });

  it('clears a stale held send when a direct send marks the comment, then counts what the message carries', async () => {
    expect(await repo.markSent(['comment-1'], 'message-1', at)).toBe(1);
    expect(count.mock.calls).toEqual([[{ where: { id: { in: ['comment-1'] }, sentMessageId: 'message-1' } }]]);

    expect(updateMany.mock.calls).toEqual([[{
      where: { id: { in: ['comment-1'] }, sentAt: null },
      data: { sentAt: at, sentMessageId: 'message-1', pendingSendId: null, unsentByType: null, unsentById: null },
    }]]);
  });
});
