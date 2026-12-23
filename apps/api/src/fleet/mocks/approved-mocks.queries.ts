/**
 * mock-publish: the one definition of a thread's approved mocks. The mock repository reads it for one thread; the
 * thread repository reads it for the threads of a page and splits it per worktree (`mocksForWorktree`), without importing `MocksModule` (which imports the thread
 * store, so the dependency cannot run the other way).
 */
import type { ThreadMockRef } from '@nathapp/fleet-protocol';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';

export type ApprovedMockRow = ThreadMockRef & { threadId: string; targetRepoIds: string[] };

/**
 * The ACTIVE mocks of the threads that have an approved version whose bytes are still stored, in one statement: the
 * join names the version by the mock's own `approvedVersion`, which a Prisma relation filter cannot express.
 */
export async function readApprovedMocks(
  db: Pick<PrismaClient, '$queryRaw'>,
  threadIds: readonly string[],
): Promise<ApprovedMockRow[]> {
  if (threadIds.length === 0) return [];
  return db.$queryRaw<ApprovedMockRow[]>`
    SELECT m."threadId", m."targetRepoIds", m."id", m."slug", v."version", v."sha256", v."bytes"
    FROM "Mock" m
    JOIN "MockVersion" v ON v."mockId" = m."id" AND v."version" = m."approvedVersion" AND v."expiredAt" IS NULL
    WHERE m."status" = 'ACTIVE' AND m."threadId" IN (${Prisma.join([...threadIds])})`;
}
