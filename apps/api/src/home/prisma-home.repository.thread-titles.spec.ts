import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../generated/prisma/client';
import { PrismaHomeRepository } from './prisma-home.repository';

vi.mock('../fleet/jobs/attention-failures.query', () => ({ findAttentionFailureIds: vi.fn(async () => ['j1']) }));

describe('PrismaHomeRepository thread titles (#760)', () => {
  const readable = { where: { OR: [{ kind: { not: 'WORKSPACE' } }, { createdById: 'u1' }] }, select: { title: true } };

  it.each(['findFailedJobs', 'findBlockedJobs'] as const)('%s reads only a title the viewer may see', async (method) => {
    const findMany = vi.fn(async (_args: { select: { thread: unknown } }) => []);
    const repository = new PrismaHomeRepository({ client: { fleetJob: { findMany } } } as unknown as PrismaService<PrismaClient>);

    if (method === 'findFailedJobs') await repository.findFailedJobs(['p1'], new Date(), 5, 'u1');
    else await repository.findBlockedJobs(['j1'], 5, 'u1');

    expect(findMany.mock.calls[0]?.[0].select.thread).toEqual(readable);
  });
});
