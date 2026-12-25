import type { ThreadMockSet } from '@nathapp/fleet-protocol';
import type { PrismaClient } from '../../src/generated/prisma/client';
import { mockSetOf } from '../../src/fleet/mocks/mock-set';
import { readPublishMockSource } from '../../src/fleet/mocks/publish-mock-source.query';

/** The set a publish of the thread's worktree of `repoId` would carry now, by the query a publish uses. */
export async function publishMockSet(prisma: PrismaClient, threadId: string, repoId: string): Promise<ThreadMockSet> {
  return mockSetOf((await readPublishMockSource(prisma, threadId, repoId))?.approved ?? []);
}
