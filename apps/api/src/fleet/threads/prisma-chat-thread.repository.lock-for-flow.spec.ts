import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { PrismaChatThreadRepository } from './prisma-chat-thread.repository';

describe('PrismaChatThreadRepository.lockForFlow (#760)', () => {
  it('does not find a workspace thread', async () => {
    const findFirst = vi.fn(async (_args: { where: unknown }) => null);
    const client = { $queryRaw: vi.fn(async () => []), chatThread: { findFirst } };
    const unused = undefined as never;
    const repository = new PrismaChatThreadRepository(
      { client } as unknown as PrismaService<PrismaClient>,
      unused, unused, unused, unused, unused, unused, unused, unused, unused, unused,
    );

    await expect(repository.lockForFlow('p1', 't1')).resolves.toBeNull();
    expect(findFirst.mock.calls[0]?.[0].where).toEqual({ id: 't1', projectId: 'p1', kind: { not: 'WORKSPACE' } });
  });
});
