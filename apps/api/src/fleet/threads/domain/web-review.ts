/**
 * thread-web-trust US-004: the validated `webReview` of an approval request, as the runner reports it and as the
 * pending approval column stores it. One decoder serves the line parser and the column reader so a stored review
 * is always one the parser would have accepted. Untrusted input: any violation discards the whole review.
 */

export interface ThreadWebReviewRead {
  seq: number;
  title: string;
  url: string;
}

export interface ThreadWebReview {
  readCount: number;
  incomplete: boolean;
  reads: ThreadWebReviewRead[];
}

export const WEB_REVIEW_LIMITS = { reads: 50, title: 200, url: 2000 } as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
};

/** NUL and lone surrogates cannot be stored in JSONB; they become U+FFFD. */
function storableText(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : Number.NaN;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index] + value[index + 1];
        index += 1;
      } else result += '\uFFFD';
    } else if (code >= 0xdc00 && code <= 0xdfff || code === 0) result += '\uFFFD';
    else result += value[index];
  }
  return result;
}

const codePoints = (value: string): number => [...value].length;

function isPlainWebUrl(value: string): boolean {
  if (value.includes('?') || value.includes('#') || storableText(value) !== value) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

function decodeRead(value: unknown, readCount: number): ThreadWebReviewRead | null {
  if (!isRecord(value) || !hasExactKeys(value, ['seq', 'title', 'url'])) return null;
  const { seq, title, url } = value;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || seq > readCount) return null;
  if (typeof title !== 'string' || codePoints(title) > WEB_REVIEW_LIMITS.title) return null;
  if (typeof url !== 'string' || codePoints(url) > WEB_REVIEW_LIMITS.url || !isPlainWebUrl(url)) return null;
  return { seq, title: storableText(title), url };
}

/**
 * The review `value` carries, or undefined when it must be discarded. `webExposure` is the entry's own flag: a review
 * without it is never kept. Only the review is dropped; the caller keeps the rest of the entry.
 */
export function decodeWebReview(value: unknown, webExposure: boolean): ThreadWebReview | undefined {
  if (!webExposure || !isRecord(value) || !hasExactKeys(value, ['readCount', 'incomplete', 'reads'])) return undefined;
  const { readCount, incomplete, reads } = value;
  if (typeof readCount !== 'number' || !Number.isSafeInteger(readCount) || readCount < 1) return undefined;
  if (typeof incomplete !== 'boolean') return undefined;
  if (!Array.isArray(reads) || reads.length > WEB_REVIEW_LIMITS.reads) return undefined;
  const decoded: ThreadWebReviewRead[] = [];
  for (const raw of reads) {
    const read = decodeRead(raw, readCount);
    if (read === null) return undefined;
    const previous = decoded[decoded.length - 1];
    if (previous !== undefined && read.seq < previous.seq) return undefined;
    decoded.push(read);
  }
  if (!incomplete) {
    if (decoded.length === 0 || decoded.length >= WEB_REVIEW_LIMITS.reads) return undefined;
    for (let i = 1; i < decoded.length; i += 1) {
      const gap = (decoded[i] as ThreadWebReviewRead).seq - (decoded[i - 1] as ThreadWebReviewRead).seq;
      if (gap > 1) return undefined;
    }
    if ((decoded[decoded.length - 1] as ThreadWebReviewRead).seq !== readCount) return undefined;
  }
  return { readCount, incomplete, reads: decoded };
}
