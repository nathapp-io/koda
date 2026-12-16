import { THREAD_STREAM_LIMITS, type ThreadWebReview } from '@nathapp/fleet-protocol';
import { WEB_READ_CAP, WEB_READ_TITLE_MAX, WEB_READ_URL_MAX, type WebExposure, type WebRead } from '@nathapp/nax-agent/web';
import { redactSecrets } from '@nathapp/nax-agent/redact';

/** The live review bindings one session keeps. */
export const WEB_REVIEW_BINDING_CAP = 20;

/** What a grant-bearing answer is later checked against (US-003). */
export interface WebReviewBinding {
  readonly readCount: number;
  readonly incomplete: boolean;
  /** Epoch ms, from the request's `expiresAt`. */
  readonly expiresAtMs: number;
  /** The live exposure the review was captured from; a grant applies only to that same exposure (US-003). */
  readonly exposure?: WebExposure;
}

function lineBytes(event: unknown): number {
  return Buffer.byteLength(`${JSON.stringify(event)}\n`, 'utf8');
}

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** Scheme + host + path only; null for anything that is not a valid HTTP(S) URL. */
function normalizeUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return `${url.protocol}//${url.host}${url.pathname}`;
}

function sanitize(read: WebRead): { seq: number; title: string; url: string } | null {
  if (typeof read.title !== 'string' || typeof read.url !== 'string') return null;
  const normalized = normalizeUrl(read.url);
  if (normalized === null) return null;
  const url = redactSecrets(normalized);
  const title = redactSecrets(read.title);
  if (codePoints(title) > WEB_READ_TITLE_MAX || codePoints(url) > WEB_READ_URL_MAX) return null;
  return { seq: read.seq, title, url };
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function nonDecreasing(reads: readonly WebRead[]): boolean {
  let last = -1;
  for (const read of reads) {
    if (!isCount(read.seq) || read.seq < last) return false;
    last = read.seq;
  }
  return true;
}

/**
 * The bounded review for one approval request, or null when the event is not a reviewable web ask. `event` is the whole
 * `approval_requested` event: the review is trimmed against its serialized line, oldest entries first.
 */
export function buildWebReview(
  event: Record<string, unknown>,
  exposure: WebExposure | null,
): ThreadWebReview | null {
  if (exposure === null || event.webExposure !== true || event.answerable === false) return null;
  if (!exposure.isExposed()) return null;
  const snapshot = exposure.snapshot();
  const { readCount, trustedThrough } = snapshot;
  if (!isCount(readCount) || readCount <= 0) return null;
  if (trustedThrough !== null && !isCount(trustedThrough)) return null;
  if (trustedThrough === readCount) return null;
  if (!nonDecreasing(snapshot.reads)) return null;
  const unvouched = exposure.unvouchedReads();
  if (!nonDecreasing(unvouched)) return null;

  let incomplete = snapshot.reads.length >= WEB_READ_CAP || unvouched.length === 0;
  for (let i = 1; i < unvouched.length; i += 1) {
    const gap = (unvouched[i]?.seq ?? 0) - (unvouched[i - 1]?.seq ?? 0);
    if (gap > 1) incomplete = true;
  }
  if (unvouched.length > 0) {
    if ((unvouched[0]?.seq ?? 0) !== (trustedThrough ?? 0) + 1) incomplete = true;
    if ((unvouched[unvouched.length - 1]?.seq ?? 0) !== readCount) incomplete = true;
  }
  const reads: ThreadWebReview['reads'] = [];
  for (const read of unvouched) {
    const clean = sanitize(read);
    if (clean === null) incomplete = true;
    else reads.push(clean);
  }

  const fits = (review: ThreadWebReview): boolean => lineBytes({ ...event, webReview: review }) <= THREAD_STREAM_LIMITS.lineMaxBytes;
  let review: ThreadWebReview = { readCount, incomplete, reads };
  if (fits(review)) return review;
  // Binary search for the most (newest) entries that fit; the review is marked incomplete once anything is dropped.
  let low = 0;
  let high = reads.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits({ readCount, incomplete: true, reads: reads.slice(reads.length - middle) })) low = middle;
    else high = middle - 1;
  }
  review = { readCount, incomplete: true, reads: reads.slice(reads.length - low) };
  return fits(review) ? review : null;
}

/** Bounded, expiring bindings keyed by request id. */
export class WebReviewBindings {
  private readonly bindings = new Map<string, WebReviewBinding>();

  /** Drops expired bindings; true when a new one fits. */
  hasRoom(nowMs: number): boolean {
    for (const [id, binding] of this.bindings) if (binding.expiresAtMs <= nowMs) this.bindings.delete(id);
    return this.bindings.size < WEB_REVIEW_BINDING_CAP;
  }

  bind(requestId: string, binding: WebReviewBinding): void {
    this.bindings.set(requestId, binding);
  }

  get(requestId: string): WebReviewBinding | undefined {
    return this.bindings.get(requestId);
  }

  release(requestId: string): void {
    this.bindings.delete(requestId);
  }

  clear(): void {
    this.bindings.clear();
  }

  get size(): number {
    return this.bindings.size;
  }
}

/**
 * Enriches an `approval_requested` event with its review and binds it. Returns the event to write: the original when no
 * review applies or fits.
 */
export function enrichApproval<E>(
  event: E,
  exposure: WebExposure | null,
  bindings: WebReviewBindings,
  nowMs: number,
): E {
  const record = event as unknown as Record<string, unknown>;
  if (typeof record !== 'object' || record === null || record.type !== 'approval_requested') return event;
  const requestId = record.requestId;
  if (typeof requestId !== 'string' || typeof record.expiresAt !== 'string') return event;
  const expiresAtMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return event;
  if (!bindings.hasRoom(nowMs)) return event;
  const review = buildWebReview(record, exposure);
  if (review === null) return event;
  bindings.bind(requestId, { readCount: review.readCount, incomplete: review.incomplete, expiresAtMs, ...(exposure === null ? {} : { exposure }) });
  return { ...record, webReview: review } as unknown as E;
}

/** A validated `webTrust` on an allow answer. */
export interface WebTrustRequest {
  readonly throughReadCount: number;
  readonly confirmOmitted: boolean;
}

const WEB_TRUST_KEYS: ReadonlySet<string> = new Set(['grant', 'throughReadCount', 'confirmOmitted']);

/**
 * US-003: the `webTrust` of a THREAD_ANSWER payload. `undefined` when the payload carries none (`webTrust` absent),
 * `null` when it carries one that is invalid in shape or combination (only an allow with no text may carry one).
 */
export function readWebTrust(payload: Record<string, unknown>): WebTrustRequest | null | undefined {
  if (!('webTrust' in payload)) return undefined;
  if (payload.decision !== 'allow' || 'text' in payload) return null;
  const trust = payload.webTrust;
  if (typeof trust !== 'object' || trust === null || Array.isArray(trust)) return null;
  if (Object.getPrototypeOf(trust) !== Object.prototype) return null;
  const record = trust as Record<string, unknown>;
  if (Object.keys(record).some((key) => !WEB_TRUST_KEYS.has(key))) return null;
  if (record.grant !== 'until-next-read') return null;
  const count = record.throughReadCount;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) return null;
  if ('confirmOmitted' in record && record.confirmOmitted !== true) return null;
  return { throughReadCount: count, confirmOmitted: record.confirmOmitted === true };
}

/**
 * US-003: the reason a grant must be refused before the answer reaches the session, or null when it may proceed.
 * `exposure` is the run's live native exposure; the binding must have been captured against that same exposure.
 */
export function refuseGrant(
  trust: WebTrustRequest,
  binding: WebReviewBinding | undefined,
  exposure: WebExposure | null,
  nowMs: number,
): string | null {
  if (binding === undefined) return 'no review';
  if (binding.expiresAtMs <= nowMs) return 'review expired';
  if (exposure === null || binding.exposure !== exposure) return 'foreign session';
  if (!exposure.isExposed()) return 'unexposed';
  if (!isCount(binding.readCount) || binding.readCount <= 0) return 'no reads';
  if (trust.throughReadCount !== binding.readCount) return 'count mismatch';
  if (binding.incomplete && !trust.confirmOmitted) return 'omitted not confirmed';
  const { readCount, trustedThrough } = exposure.snapshot();
  if (!isCount(readCount) || readCount <= 0 || readCount < binding.readCount) return 'stale review';
  if (trustedThrough !== null && (!isCount(trustedThrough) || trustedThrough > binding.readCount)) return 'stale review';
  return null;
}
