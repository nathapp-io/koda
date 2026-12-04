import { describe, expect, test } from 'bun:test';
import { THREAD_STREAM_LIMITS } from '@nathapp/fleet-protocol';
import { publishedLineFits } from './thread-published-line';

describe('publishedLineFits PR limits (US-009)', () => {
  test('AC-8 rejects PR error detail longer than 500 characters', () => {
    expect(publishedLineFits([], [], { error: 'pr_failed', detail: 'x'.repeat(501) })).toBe(false);
  });

  test('AC-9 rejects a 500-character four-byte PR detail when its serialized line exceeds the limit', () => {
    const pr = { error: 'pr_failed' as const, detail: '𐀀'.repeat(500) };
    const paths = Array.from({ length: 200 }, (_, index) => `${String(index).padStart(3, '0')}/${'p'.repeat(250)}`);
    const ignored = paths.map((path) => `i${path}`);
    const line = { type: 'published', at: '9999-12-31T23:59:59.999Z', sha: 'f'.repeat(64), paths, ignored, specPresent: false, pr };
    expect(Buffer.byteLength(`${JSON.stringify(line)}\n`, 'utf8')).toBeGreaterThan(THREAD_STREAM_LIMITS.lineMaxBytes);
    expect(publishedLineFits(paths, ignored, pr)).toBe(false);
  });
});
