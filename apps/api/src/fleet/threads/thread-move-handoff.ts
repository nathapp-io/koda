export const THREAD_MOVE_HANDOFF_MAX_CHARS = 24_000;
export const THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS = 4_000;

const HEADER = 'This thread continues in a fresh session. The earlier conversation is below; tool calls and their results were not kept.';

export interface MoveHandoffMessage {
  role: string;
  status: string;
  content: string;
}

/** Builds a bounded, human-visible transcript excerpt for a session moved to another runner. */
export function buildMoveHandoff(messages: readonly MoveHandoffMessage[]): string {
  const kept: string[] = [];
  let total = HEADER.length + 2;
  for (const message of messages) {
    if (!['user', 'assistant'].includes(message.role) || !['complete', 'steered'].includes(message.status)) continue;
    const entry = `[${message.role}] ${message.content.slice(0, THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS)}`;
    const size = entry.length + (kept.length === 0 ? 0 : 1);
    if (total + size > THREAD_MOVE_HANDOFF_MAX_CHARS) break;
    kept.push(entry);
    total += size;
  }
  return kept.length ? `${HEADER}\n\n${kept.reverse().join('\n')}` : HEADER;
}
