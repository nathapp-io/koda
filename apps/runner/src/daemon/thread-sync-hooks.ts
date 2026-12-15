import type { Supervisor } from '../supervisor/supervisor';
import type { SyncLoop } from '../sync/sync-loop';

export function threadSyncDeps(
  supervisor: Pick<Supervisor, 'idleThreadSessions' | 'releaseIdleThread'>,
): { idleThreadSessions: () => number; onThreadCapacityPressure: (capacity: number) => void } {
  return {
    idleThreadSessions: () => supervisor.idleThreadSessions(),
    onThreadCapacityPressure: (capacity) => supervisor.releaseIdleThread(capacity),
  };
}

export function wireThreadIdleWake(
  supervisor: Pick<Supervisor, 'onThreadIdle'>,
  loop: Pick<SyncLoop, 'wake'>,
): () => void {
  return supervisor.onThreadIdle(() => loop.wake());
}
