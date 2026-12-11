import type { Prisma, PrismaClient } from '../../src/generated/prisma/client';

/** Insert exactly one row, without the legacy routes or their approval gates. */
export function seedVcsConnection(prisma: PrismaClient, data: Prisma.VcsConnectionUncheckedCreateInput) {
  return prisma.vcsConnection.create({ data: { ...data, fleetRepoId: data.fleetRepoId ?? null } });
}
