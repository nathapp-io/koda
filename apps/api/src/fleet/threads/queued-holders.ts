import type { QueuedVerdict } from '../jobs/placement.service';
import type { ChatThreadRepository, ThreadScope } from './domain/chat-thread.domain';

/** Only show sessions in the same read scope as the detail request. Keep placement runner IDs internal. */
export async function withSlotHolders(threads: ChatThreadRepository, scope: ThreadScope, queued: QueuedVerdict | null) {
  const ids = queued?.reasons.flatMap(row => row.runnerId ? [row.runnerId] : []);
  if (!queued || !ids?.length) return queued;
  const [sessions, counts] = await Promise.all([
    threads.slotHolders(scope, ids),
    threads.slotSessionCounts(ids),
  ]);
  return {
    ...queued,
    reasons: queued.reasons.map(({ runnerId, ...row }) => {
      if (!runnerId) return row;
      const visible = sessions.filter(session => session.runnerId === runnerId);
      return {
        ...row,
        holders: visible.map(({ id, title, jobId, turnId, createdById }) => ({ id, title, jobId, turnId, createdById })),
        hiddenHolders: Math.max(0, (counts.get(runnerId) ?? 0) - visible.length),
      };
    }),
  };
}
