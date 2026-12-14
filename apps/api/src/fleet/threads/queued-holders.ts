import type { QueuedVerdict } from '../jobs/placement.service';
import type { ChatThreadRepository, ThreadScope } from './domain/chat-thread.domain';

/** Only show sessions in the same read scope as the detail request. Keep placement runner IDs internal. */
export async function withSlotHolders(threads: ChatThreadRepository, scope: ThreadScope, queued: QueuedVerdict | null) {
  const ids = queued?.reasons.flatMap(row => row.runnerId ? [row.runnerId] : []);
  if (!queued || !ids?.length) return queued;
  const sessions = await threads.slotHolders(scope, ids);
  return {
    ...queued,
    reasons: queued.reasons.map(({ runnerId, ...row }) => runnerId ? {
      ...row, holders: sessions.filter(s => s.runnerId === runnerId).map(({ id, title, jobId, turnId }) => ({ id, title, jobId, turnId })),
    } : row),
  };
}
