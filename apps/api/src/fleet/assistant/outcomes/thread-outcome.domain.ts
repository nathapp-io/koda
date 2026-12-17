/**
 * thread-pipeline-awareness US-005: the ledger a thread outcome event writes into (`ThreadOutcome`) and the token
 * behind which the repository that writes it is provided. Module-private, like `AssistantActionRequestRepository`:
 * nothing outside the assistant module reads it.
 */
export const THREAD_OUTCOME_REPOSITORY = Symbol('THREAD_OUTCOME_REPOSITORY');

/** One stored outcome: the note message it wrote and the delivery marks the next turn's send sets (`deliveredAt`). */
export interface ThreadOutcomeRecord {
  id: string;
  threadId: string;
  eventId: string;
  content: string;
  wake: boolean;
  noteMessageId: string | null;
  deliveredAt: Date | null;
  deliveredMessageId: string | null;
  createdAt: Date;
}

/** The ledger row one event stores: the note text, whether it wakes the thread and the message it wrote. */
export interface NewThreadOutcome {
  threadId: string;
  eventId: string;
  content: string;
  wake: boolean;
  noteMessageId: string;
}

export interface ThreadOutcomeRepository {
  /**
   * Locks the thread row (`FOR UPDATE`), matching the transcript writer's lock order, and answers false when the
   * row is already gone — a deleted thread has no one to tell, so nothing is written.
   */
  lockThread(threadId: string): Promise<boolean>;
  /** The ledger row an `eventId` already wrote, or null: `eventId` is unique, so a redelivery stores nothing. */
  findByEventId(eventId: string): Promise<ThreadOutcomeRecord | null>;
  /** Inserts the `role: 'system'` transcript note and answers its id. */
  insertSystemNote(threadId: string, content: string): Promise<string>;
  /** Inserts the ledger row in the caller's transaction. */
  insertOutcome(outcome: NewThreadOutcome): Promise<ThreadOutcomeRecord>;
}
