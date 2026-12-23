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
      data: { sentAt: null, sentMessageId: null },
    }]]);
  });

  it('makes no query for an empty list', async () => {
    expect(await repo.unmarkForMessages([])).toBe(0);

    expect(updateMany).not.toHaveBeenCalled();
  });
});
