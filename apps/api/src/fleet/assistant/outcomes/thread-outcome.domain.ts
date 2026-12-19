import type { ThreadOutcomeRequester } from '../../common/thread-outcome-events';
import { THREAD_QUEUED_INPUT_LIMIT } from '../../threads/thread-send-rules';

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

/**
 * thread-pipeline-awareness US-007: what a wake is judged on, read under the thread row lock the caller holds. The
 * note and the ledger row are written either way — this only decides whether the event also asks for a turn.
 */
export interface ThreadWakeState {
  /** The thread's status: an ARCHIVED thread is told nothing new, so nothing wakes it. */
  status: string;
  /** A `waiting` message with `origin: 'wake'` already asks for the turn this event would ask for again. */
  wakePending: boolean;
  /** How many queued messages (`waiting` or `steering`) the thread holds, against `THREAD_QUEUED_INPUT_LIMIT`. */
  queuedInput: number;
  /** Thread ownership/scope used to authorize the outcome requester. */
  kind: string | null;
  projectId: string;
  createdById: string;
  createdByType: string | null;
}

/** A-L1: whether the event's requester may start a turn on this thread. */
export function requesterMayWake(
  state: Pick<ThreadWakeState, 'kind' | 'createdById' | 'createdByType'>,
  requester: ThreadOutcomeRequester,
  heldKeys: ReadonlySet<string>,
): boolean {
  const creatorType = state.createdByType ?? 'USER';
  if (requester.id === state.createdById && requester.type === creatorType) return true;
  return state.kind !== 'WORKSPACE' && heldKeys.has('thread.message.send');
}

/**
 * US-007: whether a thread may take the wake message an outcome event asks for. An archived thread is not woken, a
 * pending wake already asks for the turn, and a thread at its queued-input limit leaves the wake to the next message
 * a person or an agent sends — the note and the ledger row are stored either way, so nothing is lost.
 */
export function threadMayWake(state: ThreadWakeState | null): boolean {
  return state !== null && state.status === 'ACTIVE' && !state.wakePending && state.queuedInput < THREAD_QUEUED_INPUT_LIMIT;
}

/**
 * US-007: the `origin: 'wake'` waiting message one woken event inserts. It is a `user` message the thread's turn
 * starts from, so it needs an author: the event's requester, never the system component that wrote it. Its
 * `clientMessageId` names the ledger row (`wake-<ledgerId>`) — the thread's own client id key, so a wake cannot
 * double-insert.
 */
export interface NewThreadWakeMessage {
  threadId: string;
  clientMessageId: string;
  content: string;
  authorUserId: string;
  authorType: ThreadOutcomeRequester['type'];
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
  /** US-007: the facts a wake is judged on, or null when the thread row is gone. Reads only. */
  wakeState(threadId: string): Promise<ThreadWakeState | null>;
  /** US-007: inserts the `origin: 'wake'` waiting message in the caller's transaction and answers its id. */
  insertWakeMessage(message: NewThreadWakeMessage): Promise<string>;
}
