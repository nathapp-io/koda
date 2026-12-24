import type { Prisma } from '../../generated/prisma/client';
import { isThreadKind } from './thread-jobs';

/** #760: the threads whose title and id a job view may show this viewer; a workspace thread is its creator's alone. */
export const readableThreadWhere = (viewerId: string): Prisma.ChatThreadWhereInput =>
  // No viewer shows no workspace thread: an absent id must not become an unfiltered branch.
  viewerId ? { OR: [{ kind: { not: 'WORKSPACE' } }, { createdById: viewerId }] } : { kind: { not: 'WORKSPACE' } };

/**
 * #760: a THREAD job's `feature` is `thread-<threadId>`, so it names the thread as its id does. A viewer who may not see
 * the thread is answered the bare word.
 */
export const jobFeatureFor = (job: { command: string; feature: string }, threadReadable: boolean): string =>
  threadReadable || !isThreadKind(job.command) ? job.feature : 'thread';
