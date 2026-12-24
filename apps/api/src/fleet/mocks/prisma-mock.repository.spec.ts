import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { PrismaMockRepository } from './prisma-mock.repository';

const setup = () => {
  const findMany = vi.fn(async (_args: unknown) => []);
  const count = vi.fn(async (_args: unknown) => 0);
  const repository = new PrismaMockRepository({ client: { mock: { findMany, count } } } as unknown as PrismaService<PrismaClient>);
  return { repository, findMany, count };
};

const NOT_WORKSPACE = { kind: { not: 'WORKSPACE' } };

describe('PrismaMockRepository list queries', () => {
  it('leaves workspace threads out of the project list and its total', async () => {
    const { repository, findMany, count } = setup();

    await repository.listByProject('p1', { status: 'ALL', threadId: 't1' }, 0, 10);

    const where = { projectId: 'p1', thread: NOT_WORKSPACE, threadId: 't1' };
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(count).toHaveBeenCalledWith({ where });
  });

  it('lists a thread through the project door only when it is not a workspace thread', async () => {
    const { repository, findMany } = setup();

    await repository.listByThread({ kind: 'project', projectId: 'p1' }, 't1');

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { threadId: 't1', projectId: 'p1', thread: NOT_WORKSPACE },
    }));
  });

  it('lists a thread through the workspace door only when it is the caller\'s own workspace thread', async () => {
    const { repository, findMany } = setup();

    await repository.listByThread({ kind: 'workspace', userId: 'user-kl' }, 't1');

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { threadId: 't1', thread: { kind: 'WORKSPACE', createdById: 'user-kl' } },
    }));
  });
});
