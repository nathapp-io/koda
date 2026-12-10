export const THREAD_MOVE_HANDOFF_MAX_CHARS = 24_000;
export const THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS = 4_000;
/**
 * branch fix M1: how many messages one read of a thread's conversation returns. The caller pages newest first and stops
 * as soon as `moveHandoffFilled` answers, so a fresh-session send reads what the handoff can hold instead of the whole
 * transcript.
 */
export const THREAD_MOVE_HANDOFF_PAGE_SIZE = 50;

const HEADER = 'This thread continues in a fresh session. The earlier conversation is below; tool calls and their results were not kept.';

export interface MoveHandoffMessage {
  role: string;
  status: string;
  content: string;
}

/** The one entry `buildMoveHandoff` would emit for a message, or null when the message is not part of the handoff. */
function handoffEntry(message: MoveHandoffMessage): string | null {
  if (!['user', 'assistant'].includes(message.role) || !['complete', 'steered'].includes(message.status)) return null;
  return `[${message.role}] ${message.content.slice(0, THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS)}`;
}

/**
 * Walks messages newest first, keeping those the header is allowed to carry, and stops before the total passes
 * `THREAD_MOVE_HANDOFF_MAX_CHARS`. The kept entries come back newest first; the caller reverses them.
 */
function scanMoveHandoff(messages: readonly MoveHandoffMessage[]): { kept: string[]; full: boolean } {
  const kept: string[] = [];
  let total = HEADER.length + 2;
  for (const message of messages) {
    const entry = handoffEntry(message);
    if (entry === null) continue;
    const size = entry.length + (kept.length === 0 ? 0 : 1);
    if (total + size > THREAD_MOVE_HANDOFF_MAX_CHARS) return { kept, full: true };
    kept.push(entry);
    total += size;
  }
  return { kept, full: false };
}

/**
 * branch fix M1: whether the messages read so far already fill the handoff. A caller that pages a conversation newest
 * first asks this after each page and stops once it is true, so neither the database read nor the memory held grows
 * with a long transcript; the answer is the same the whole-transcript scan would give, because messages arrive in the
 * order the scan walks them.
 */
export function moveHandoffFilled(messages: readonly MoveHandoffMessage[]): boolean {
  return scanMoveHandoff(messages).full;
}

/** Builds a bounded, human-visible transcript excerpt for a session moved to another runner. */
export function buildMoveHandoff(messages: readonly MoveHandoffMessage[]): string {
  const { kept } = scanMoveHandoff(messages);
  return kept.length ? `${HEADER}\n\n${kept.reverse().join('\n')}` : HEADER;
}
