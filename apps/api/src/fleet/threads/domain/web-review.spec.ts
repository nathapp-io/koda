import { decodeWebReview } from './web-review';
import { readPendingApprovals } from './pending-approvals';

const read = (seq: number, over: Record<string, unknown> = {}) => ({ seq, title: 'Guide', url: 'https://example.org/guide', ...over });
const review = (over: Record<string, unknown> = {}) => ({ readCount: 5, incomplete: true, reads: [read(5), read(5, { title: 'FAQ', url: 'https://example.org/faq' })], ...over });
const stored = (webReview: unknown, webExposure: unknown = true) => ({
  requestId: 'r1', tool: 'web', summary: 's', expiresAt: '2026-11-24T01:00:00.000Z', webExposure, webReview,
});

describe('decodeWebReview', () => {
  it('keeps the example review exactly', () => {
    expect(decodeWebReview(review(), true)).toEqual(review());
  });

  it.each<[string, unknown, boolean]>([
    ['absent webExposure', review(), false],
    ['extra field', review({ extra: 1 }), true],
    ['missing field', { readCount: 5, incomplete: true }, true],
    ['zero readCount', review({ readCount: 0 }), true],
    ['unsafe readCount', review({ readCount: 2 ** 53 }), true],
    ['fractional readCount', review({ readCount: 1.5 }), true],
    ['non-boolean incomplete', review({ incomplete: 'no' }), true],
    ['51 reads', review({ readCount: 60, reads: Array.from({ length: 51 }, () => read(1)) }), true],
    ['decreasing seq', review({ reads: [read(5), read(4)] }), true],
    ['seq above readCount', review({ reads: [read(6)] }), true],
    ['fractional seq', review({ reads: [read(1.5)] }), true],
    ['zero seq', review({ reads: [read(0)] }), true],
    ['non-string title', review({ reads: [read(1, { title: 3 })] }), true],
    ['non-string url', review({ reads: [read(1, { url: null })] }), true],
    ['extra read field', review({ reads: [read(1, { x: 1 })] }), true],
    ['title over 200', review({ reads: [read(1, { title: 'a'.repeat(201) })] }), true],
    ['url over 2000', review({ reads: [read(1, { url: `https://e.org/${'a'.repeat(2000)}` })] }), true],
    ['credentials', review({ reads: [read(1, { url: 'https://u:p@e.org/' })] }), true],
    ['query', review({ reads: [read(1, { url: 'https://e.org/?q=1' })] }), true],
    ['fragment', review({ reads: [read(1, { url: 'https://e.org/#x' })] }), true],
    ['NUL in url', review({ reads: [read(1, { url: 'https://e.org/a\u0000b' })] }), true],
    ['lone surrogate in url', review({ reads: [read(1, { url: 'https://e.org/a\ud800b' })] }), true],
    ['ftp scheme', review({ reads: [read(1, { url: 'ftp://e.org/' })] }), true],
    ['complete with zero entries', review({ incomplete: false, reads: [] }), true],
    ['complete with a gap', review({ readCount: 3, incomplete: false, reads: [read(1), read(3)] }), true],
    ['complete with 50 entries', review({ readCount: 50, incomplete: false, reads: Array.from({ length: 50 }, () => read(50)) }), true],
    ['complete with wrong final seq', review({ readCount: 3, incomplete: false, reads: [read(1), read(2)] }), true],
  ])('discards: %s', (_name, value, exposure) => {
    expect(decodeWebReview(value, exposure)).toBeUndefined();
  });

  it('accepts titles of exactly 200 code points (astral counted once)', () => {
    expect(decodeWebReview(review({ reads: [read(1, { title: '😀'.repeat(200) })] }), true)).toBeDefined();
  });

  it('retains an incomplete review with zero reads', () => {
    expect(decodeWebReview({ readCount: 2, incomplete: true, reads: [] }, true)).toEqual({ readCount: 2, incomplete: true, reads: [] });
  });

  it('accepts a complete review with consecutive seq values and shared seq', () => {
    const value = { readCount: 2, incomplete: false, reads: [read(1), read(2), read(2)] };
    expect(decodeWebReview(value, true)).toEqual(value);
  });
});

describe('readPendingApprovals webReview', () => {
  it('keeps a valid review', () => {
    expect(readPendingApprovals([stored(review())])[0]?.webReview).toEqual(review());
  });

  it('retains an incomplete review with zero reads', () => {
    const value = { readCount: 3, incomplete: true, reads: [] };
    expect(readPendingApprovals([stored(value)])[0]?.webReview).toEqual(value);
  });

  it.each<[string, unknown, unknown]>([
    ['absent webExposure', review(), false],
    ['extra field', review({ x: 1 }), true],
    ['decreasing seq', review({ reads: [read(5), read(4)] }), true],
    ['complete with zero entries', review({ incomplete: false, reads: [] }), true],
    ['complete with a gap', review({ readCount: 3, incomplete: false, reads: [read(1), read(3)] }), true],
    ['complete with 50 entries', review({ readCount: 50, incomplete: false, reads: Array.from({ length: 50 }, () => read(50)) }), true],
    ['complete with wrong final seq', review({ readCount: 4, incomplete: false, reads: [read(1), read(2)] }), true],
    ['query url', review({ reads: [read(1, { url: 'https://e.org/?a=1' })] }), true],
  ])('discards only the review: %s', (_name, value, exposure) => {
    const [entry] = readPendingApprovals([stored(value, exposure)]);
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty('webReview');
    expect(entry?.requestId).toBe('r1');
  });
});
