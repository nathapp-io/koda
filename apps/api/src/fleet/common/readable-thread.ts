import type { Prisma } from '../../generated/prisma/client';

/** #760: the threads whose title and id a job view may show this viewer; a workspace thread is its creator's alone. */
export const readableThreadWhere = (viewerId: string): Prisma.ChatThreadWhereInput => ({
  OR: [{ kind: { not: 'WORKSPACE' } }, { createdById: viewerId }],
});
