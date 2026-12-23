/**
 * mock-publish: what the publish behind a `published` line did with the thread's mocks, read from the publish's own
 * data. Nothing is recomputed: an approval may have changed since the publish was built.
 */
import type { PrismaClient } from '../../../generated/prisma/client';
import { FleetCommandType } from '../../../common/enums';
import type { PublishedMockSet } from './thread-write-fold';

/** The turn columns a `published` line reads. */
export const PUBLISHED_TURN_SELECT = {
  openPr: true, action: true, repoId: true, mockSetSha256: true, mockSetSent: true, mockSetLeaseEpoch: true,
} as const;

/** The most publish commands of one session attempt that are searched for the line's worktree. */
const MAX_PUBLISH_COMMANDS = 100;

export async function readPublishedMockSet(
  db: Pick<PrismaClient, 'fleetCommand'>,
  input: {
    jobId: string;
    leaseEpoch: number;
    repoId: string;
    turn: { action: string; repoId: string | null; mockSetSha256: string | null; mockSetSent: boolean; mockSetLeaseEpoch: number | null } | null;
  },
): Promise<PublishedMockSet> {
  const { jobId, leaseEpoch, repoId, turn } = input;
  if (turn?.action === 'PUBLISH') {
    // The turn addressed one worktree; a line naming another records nothing there. No repository means the only one.
    if (turn.repoId && turn.repoId !== repoId) return {};
    // A line of an attempt that was requeued and assigned again must not read the newer assignment's set.
    if (turn.mockSetLeaseEpoch !== leaseEpoch || !turn.mockSetSha256) return {};
    return turn.mockSetSent ? { sent: [turn.mockSetSha256] } : { unsent: turn.mockSetSha256 };
  }
  if (turn?.action !== 'SESSION') return {};
  // A live publish is its command. A line names no command but echoes its digest, so every publish of this worktree
  // counts as sent: queued publishes answer in turn, each with its own. A line that echoes none is matched with the
  // newest command for what it could not send.
  const commands = await db.fleetCommand.findMany({
    where: {
      jobId, leaseEpoch, type: FleetCommandType.THREAD_PUBLISH,
      OR: [{ ackResult: null }, { ackResult: { not: 'rejected' } }],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MAX_PUBLISH_COMMANDS,
    select: { payload: true, mockSetUnsentSha256: true },
  });
  const own = commands.flatMap((command) => {
    const payload = command.payload as { repoId?: string; mocks?: { sha256: string } };
    // Only a PROJECT thread's command names a repository; a REPO thread has the one worktree.
    return payload.repoId === undefined || payload.repoId === repoId
      ? [{ sent: payload.mocks?.sha256, unsent: command.mockSetUnsentSha256 }]
      : [];
  });
  const unsent = own[0]?.unsent;
  return { sent: own.flatMap((command) => command.sent ?? []), ...(unsent ? { unsent } : {}) };
}
