/**
 * thread-steer US-003: emitted only after the transaction that left a thread with a message worth a turn (`waiting`, or
 * a batch whose turn ended) commits. `ThreadWaitingListener` (US-004) starts that turn; the event carries the thread
 * alone, so the listener re-reads what is waiting instead of trusting a snapshot the commit may have moved on.
 *
 * Best-effort like `THREAD_SPEC_PUBLISHED`: the bus is in-process, and a failing listener is logged by the producer,
 * never thrown back into the caller that committed.
 */
export const THREAD_WAITING_CHECK = 'thread.waiting.check';

export interface ThreadWaitingCheckEvent {
  threadId: string;
}
