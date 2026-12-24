/** mock-publish: what a publish of one worktree starts from. The job store reads it; it imports no Nest module. */
import type { PrismaClient } from '../../generated/prisma/client';
import { readApprovedMocks, type ApprovedMockRow } from './approved-mocks.queries';
import { mocksForWorktree } from './mock-targets';

export interface PublishMockRows { approved: ApprovedMockRow[]; publishedMockSetSha256: string | null }

/** Null when the thread has no live worktree of `repoId`; without one named, when it does not have exactly one. */
export async function readPublishMockSource(
  db: Pick<PrismaClient, '$queryRaw' | 'threadWorktree'>,
  threadId: string,
  repoId: string | null,
): Promise<PublishMockRows | null> {
  // All the worktrees, removed ones included: which mocks one of them gets depends on what the others declare(d).
  const worktrees = await db.threadWorktree.findMany({
    where: { threadId },
    select: { repoId: true, latestSpecUiImpact: true, publishedMockSetSha256: true, removedAt: true },
  });
  const live = worktrees.filter((worktree) => worktree.removedAt === null);
  const addressed = repoId ? live.filter((worktree) => worktree.repoId === repoId) : live;
  if (addressed.length !== 1) return null;
  const approved = mocksForWorktree(await readApprovedMocks(db, [threadId]), addressed[0], worktrees);
  return { approved, publishedMockSetSha256: addressed[0].publishedMockSetSha256 };
}
