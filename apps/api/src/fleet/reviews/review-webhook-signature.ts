import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * US-005: the two comparisons the GitHub review webhook route makes before it does any work.
 *
 * A delivery is authenticated by the App's webhook secret, which the instance holds in
 * `GITHUB_APP_WEBHOOK_SECRET`; GitHub signs the bytes it posts and nothing about the request is
 * otherwise trustworthy. Both comparisons answer `false` rather than throwing, so a header of any
 * shape (absent, empty, another scheme, a truncated digest) is a refused delivery and never a 5xx.
 */

/** The only scheme GitHub's `X-Hub-Signature-256` header uses. */
const HUB_SIGNATURE_PREFIX = 'sha256=';

/**
 * Whether the received secret is the expected one, in time that does not depend on where the two
 * first differ. Different lengths answer `false` up front: `crypto.timingSafeEqual` throws on
 * buffers of unequal length, and the length of a secret is not the secret.
 */
export function safeEqualSecret(expected: string, received: string): boolean {
  const expectedBytes = Buffer.from(expected, 'utf8');
  const receivedBytes = Buffer.from(received, 'utf8');
  if (expectedBytes.length !== receivedBytes.length) return false;
  return timingSafeEqual(expectedBytes, receivedBytes);
}

/**
 * Whether `header` is the `sha256=<hex HMAC-SHA256>` of `bytes` — the bytes that were signed, which
 * for a webhook delivery are the bytes on the wire (`signedBytesOf`), never a re-serialized body.
 *
 * The signature is computed here and compared with {@link safeEqualSecret}, so the comparison is
 * constant-time; the received header is never parsed or trusted beyond that comparison.
 */
export function verifyHubSignature(bytes: string | Uint8Array, header: string | undefined, secret: string): boolean {
  if (header === undefined || header === '') return false;
  const expected = `${HUB_SIGNATURE_PREFIX}${createHmac('sha256', secret).update(bytes).digest('hex')}`;
  return safeEqualSecret(expected, header);
}
