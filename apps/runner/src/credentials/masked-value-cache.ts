import type { MaskedValue, MaskedValueError, MaskedValueErrorReason, MaskedValueRequest } from '@nathapp/fleet-protocol';
import { SYNC_LIMITS } from '../sync/batch';
import { AnswerQueue } from './answer-queue';
import type { SecretReply } from './cred-server';

/** What one want is answered with. `value` is secret: handed to the waiter, never logged or stored. */
export type MaskedValueAnswer =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: MaskedValueErrorReason | 'timeout' | 'cancelled' | 'unavailable' };

/** The server accepts at most this many masked value requests per sync. */
export const MAX_MASKED_VALUE_REQUESTS = SYNC_LIMITS.maskedValueRequests;

const VALUE_PATTERN = /^[\x20-\x7E]{1,8192}$/;

const API_REASONS: ReadonlySet<string> = new Set<MaskedValueErrorReason>(['job_not_active', 'not_eligible', 'store_unavailable', 'not_usable']);

const refused = (reason: Extract<MaskedValueAnswer, { ok: false }>['reason']): MaskedValueAnswer => ({ ok: false, reason });

/** What the job's socket says for an answer: `none` lets nax go without the secret, `error` makes it fail loudly. */
export function secretReplyOf(answer: MaskedValueAnswer): SecretReply {
  if (answer.ok) return { ok: true, value: answer.value };
  return { ok: false, reason: answer.reason === 'not_eligible' || answer.reason === 'job_not_active' ? 'none' : 'error' };
}

const keyOf = ({ jobId, leaseEpoch, name }: MaskedValueRequest): string => JSON.stringify([jobId, leaseEpoch, name]);

/**
 * The masked value requests waiting on the sync loop. Nothing is cached: each want asks the server again, and the
 * value lives only in the promise the waiter holds.
 */
export class MaskedValueCache {
  private readonly queue = new AnswerQueue<MaskedValueRequest, MaskedValueAnswer>(keyOf);

  /** Called when a request is queued, so the sync loop can end an idle poll and ask at once. */
  onNeed(listener: () => void): () => void {
    return this.queue.onNeed(listener);
  }

  /** Queue a request. Wants made before the next sync share it; one made after it gets an answer of its own. */
  want(jobId: string, leaseEpoch: number, name: string): Promise<MaskedValueAnswer> {
    return this.queue.want({ jobId, leaseEpoch, name });
  }

  /** A caller stops waiting on `answered`; the request goes once nobody is left waiting for it. */
  withdraw(jobId: string, leaseEpoch: number, name: string, answered: Promise<MaskedValueAnswer>): void {
    this.queue.withdraw({ jobId, leaseEpoch, name }, answered);
  }

  /**
   * The requests of the next sync. An answer names no lease epoch, so only the highest one of a job asks. What goes
   * out is marked as carried; after a sync that failed it simply goes out again.
   */
  requests(): MaskedValueRequest[] {
    const all = this.queue.entries();
    const highest = new Map<string, number>();
    for (const { jobId, leaseEpoch } of all) highest.set(jobId, Math.max(highest.get(jobId) ?? leaseEpoch, leaseEpoch));
    const chosen = all.filter((entry) => entry.leaseEpoch === highest.get(entry.jobId)).slice(0, MAX_MASKED_VALUE_REQUESTS);
    this.queue.carry(chosen);
    return chosen.map(({ jobId, leaseEpoch, name }) => ({ jobId, leaseEpoch, name }));
  }

  /**
   * The server's answer to the sync that carried `requested`. It settles only waiters that sync carried. `keysPresent`
   * false means an API that hands out no masked values; true with nothing for a request leaves it for the next sync.
   */
  apply(
    requested: readonly MaskedValueRequest[],
    values: readonly MaskedValue[],
    errors: readonly MaskedValueError[],
    unknownJobIds: readonly string[],
    keysPresent: boolean,
  ): void {
    for (const request of requested) {
      const answer = this.answerFor(request, values, errors, unknownJobIds, keysPresent);
      if (answer) this.queue.settle(request, answer);
    }
  }

  /** The job epoch ended: its waiters hear so and its requests are forgotten. */
  drop(jobId: string, leaseEpoch: number): void {
    for (const entry of this.queue.entries()) {
      if (entry.jobId === jobId && entry.leaseEpoch === leaseEpoch) this.queue.drop(entry, refused('cancelled'));
    }
  }

  private answerFor(
    { jobId, name }: MaskedValueRequest,
    values: readonly MaskedValue[],
    errors: readonly MaskedValueError[],
    unknownJobIds: readonly string[],
    keysPresent: boolean,
  ): MaskedValueAnswer | null {
    if (unknownJobIds.includes(jobId)) return refused('job_not_active');
    const error = errors.find((candidate) => candidate.jobId === jobId && candidate.name === name);
    if (error) return refused(API_REASONS.has(error.reason) ? error.reason : 'unavailable');
    const found = values.find((candidate) => candidate.jobId === jobId && candidate.name === name);
    if (found) {
      const value: unknown = found.value;
      return typeof value === 'string' && VALUE_PATTERN.test(value) ? { ok: true, value } : refused('not_usable');
    }
    return keysPresent ? null : refused('unavailable');
  }
}
