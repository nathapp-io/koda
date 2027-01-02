import type { Prisma } from '../generated/prisma/client';

/** How long a closed PR is still read: it can be opened again, and a repository that cannot be reached looks closed too. */
const CLOSED_FOLLOWED_MS = 30 * 86_400_000;

/** The PR links whose state is still read from the forge. A merge is final. A closed link keeps the time it was closed at. */
export function followedPr(now: Date): Pick<Prisma.TicketLinkWhereInput, 'OR'> {
  return { OR: [
    { prState: { notIn: ['merged', 'closed'] } },
    { prState: 'closed', prUpdatedAt: { gt: new Date(now.getTime() - CLOSED_FOLLOWED_MS) } },
  ] };
}
