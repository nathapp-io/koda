import { createMockPrismaService } from '@nathapp/nestjs-prisma';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaTelegramLinkRepository } from './prisma-telegram-link.repository';

function setup() {
  const prisma = createMockPrismaService({ fn: vi.fn });
  const delegate = {
    findMany: vi.fn(async () => []),
    findUnique: vi.fn(async (): Promise<{ userId: string; chatId: string; linkedAt: Date; createdAt: Date } | null> => null),
  };
  Object.assign(prisma.client, { telegramBlockObligation: delegate });
  const tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
  const repository = new PrismaTelegramLinkRepository(
    prisma as unknown as ConstructorParameters<typeof PrismaTelegramLinkRepository>[0],
    tx as unknown as ITransactionManager,
  );
  return { repository, delegate };
}

describe('PrismaTelegramLinkRepository block recovery queries', () => {
  it('D-3: looks up suppression independently by the unique user key and returns only domain fields', async () => {
    const { repository, delegate } = setup();
    expect(await repository.owedBlock('missing')).toBeNull();
    expect(delegate.findUnique).toHaveBeenCalledWith({ where: { userId: 'missing' } });
    const obligation = { userId: 'u1', chatId: '42', linkedAt: new Date('2027-03-01T10:00:00Z') };
    delegate.findUnique.mockResolvedValue({ ...obligation, createdAt: new Date() });
    expect(await repository.owedBlock('u1')).toEqual(obligation);
    expect(delegate.findUnique).toHaveBeenLastCalledWith({ where: { userId: 'u1' } });
  });

  it('D-3: bounds the first recovery page too', async () => {
    const { repository, delegate } = setup();
    await repository.owedBlocks(20);
    expect(delegate.findMany).toHaveBeenCalledWith({ where: {}, orderBy: { userId: 'asc' }, take: 20 });
  });
  it('D-3: pages by the indexed user key with a fixed take, even if the previous row was deleted', async () => {
    const { repository, delegate } = setup();
    await repository.owedBlocks(20, 'u020');
    expect(delegate.findMany).toHaveBeenCalledWith({
      where: { userId: { gt: 'u020' } },
      orderBy: { userId: 'asc' },
      take: 20,
    });
  });
});
