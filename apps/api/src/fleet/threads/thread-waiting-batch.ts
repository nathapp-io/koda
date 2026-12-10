import { THREAD_IMAGE_LIMITS, THREAD_LIMITS } from '../common/thread-jobs';

/**
 * thread-steer US-004: one `waiting` message as the batch rule reads it. `authorType` is the stored principal type
 * (`USER` / `AGENT`, null on rows written before agents could send) and part of the author's identity: the send
 * checks that start the batch run as that principal, so two ids that read alike are still two authors.
 */
export interface WaitingBatchMessage {
  id: string;
  seq: number;
  authorUserId: string | null;
  authorType?: string | null;
  content: string;
  images: readonly { id: string }[];
}

export interface WaitingBatch<T extends WaitingBatchMessage> {
  /** The chosen messages, the lead first and then the joined ones in `seq` order. */
  messages: T[];
  /** The texts of `messages` joined with a blank line — the text the started turn carries. */
  text: string;
}

/** The text separator between two messages of one batch: a blank line, so the agent reads two turns' worth. */
const SEPARATOR = '\n\n';

/**
 * US-010: the statuses a message still joined to a batch can hold — `waiting` (its batch never started) or `pending`
 * (the batch started and its turn has not consumed it yet). A message in any other status has left the batch, so it is
 * no candidate to lead the rest when the lead is steered by a turn that never runs it.
 */
export const THREAD_BATCH_JOINED_STATUSES: readonly string[] = ['waiting', 'pending'];

/** The author identity a batch must keep: the stored id together with the principal type it names. */
const authorOf = (message: WaitingBatchMessage): string => `${message.authorType ?? 'USER'}:${message.authorUserId ?? ''}`;

/**
 * thread-steer US-004: which `waiting` messages one turn starts with, and the text it carries.
 *
 * The oldest `waiting` message (lowest `seq`) leads. Every following message joins in `seq` order while it comes from
 * the lead's author, the joined text (texts joined with a blank line) stays within `THREAD_LIMITS.messageMaxBytes` UTF-8
 * bytes, and the joined images stay within `THREAD_IMAGE_LIMITS.maxImages`. The first message that fails a rule ends
 * the batch and waits for the next start, and the messages after it are not reconsidered — so a batch is always the
 * contiguous run from the lead. Pure: it reads its argument and writes nothing.
 */
export function waitingBatch<T extends WaitingBatchMessage>(messages: readonly T[]): WaitingBatch<T> {
  const [lead, ...rest] = [...messages].sort((a, b) => a.seq - b.seq);
  if (lead === undefined) return { messages: [], text: '' };
  const author = authorOf(lead);
  const chosen = [lead];
  let text = lead.content;
  let imageCount = lead.images.length;
  for (const message of rest) {
    if (authorOf(message) !== author) break;
    const joined = `${text}${SEPARATOR}${message.content}`;
    if (Buffer.byteLength(joined, 'utf8') > THREAD_LIMITS.messageMaxBytes) break;
    if (imageCount + message.images.length > THREAD_IMAGE_LIMITS.maxImages) break;
    text = joined;
    imageCount += message.images.length;
    chosen.push(message);
  }
  return { messages: chosen, text };
}
