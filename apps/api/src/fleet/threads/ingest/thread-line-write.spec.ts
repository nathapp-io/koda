import { parseThreadLine } from './thread-line';

const SHA40 = 'a'.repeat(40);
const SHA64 = 'b'.repeat(64);

describe('parseThreadLine write-path lines (US-002)', () => {
  it('US-002 AC-1: parses a write_doc line with its path and bytes', () => {
    expect(parseThreadLine('{"type":"write_doc","path":"docs/a.md","bytes":12}')).toEqual({ type: 'write_doc', path: 'docs/a.md', bytes: 12 });
  });

  it('US-002 AC-2: rejects a write_doc line with negative bytes', () => {
    expect(parseThreadLine('{"type":"write_doc","path":"docs/a.md","bytes":-1}')).toEqual({ bad: true });
  });

  it.each([
    ['an empty path', { path: '', bytes: 1 }],
    ['a path longer than 512 characters', { path: 'p'.repeat(513), bytes: 1 }],
    ['a non-integer byte count', { path: 'docs/a.md', bytes: 1.5 }],
    ['a non-string path', { path: 3, bytes: 1 }],
  ])('US-002 AC-2: rejects a write_doc line with %s', (_description, fields) => {
    expect(parseThreadLine(JSON.stringify({ type: 'write_doc', ...fields }))).toEqual({ bad: true });
  });

  it('US-002 AC-2: keeps a write_doc path of exactly 512 characters', () => {
    const path = 'p'.repeat(512);
    expect(parseThreadLine(JSON.stringify({ type: 'write_doc', path, bytes: 0 }))).toEqual({ type: 'write_doc', path, bytes: 0 });
  });

  it('US-002 AC-3: parses a published line with its sha, paths, ignored and specPresent', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'published', sha: SHA40, paths: ['docs/a.md'], ignored: [], specPresent: true,
    }))).toEqual({ type: 'published', sha: SHA40, paths: ['docs/a.md'], ignored: [], specPresent: true });
  });

  it('US-002 AC-3: accepts a 64-character lowercase hex sha on a published line', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'published', sha: SHA64, paths: [], ignored: [], specPresent: false,
    }))).toMatchObject({ type: 'published', sha: SHA64 });
  });

  it('US-002 AC-4: rejects a published line whose sha is not hex', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'published', sha: 'xyz', paths: [], ignored: [], specPresent: false }))).toEqual({ bad: true });
  });

  it.each([
    ['an uppercase sha', 'A'.repeat(40)],
    ['a 39-character sha', 'a'.repeat(39)],
    ['a 41-character sha', 'a'.repeat(41)],
  ])('US-002 AC-4: rejects a published line whose sha is %s', (_description, sha) => {
    expect(parseThreadLine(JSON.stringify({ type: 'published', sha, paths: [], ignored: [], specPresent: false }))).toEqual({ bad: true });
  });

  it.each([
    ['paths holding more than 200 entries', { paths: Array.from({ length: 201 }, (_, i) => `d${i}.md`), ignored: [] }],
    ['an empty path entry', { paths: [''], ignored: [] }],
    ['a path entry longer than 512 characters', { paths: ['p'.repeat(513)], ignored: [] }],
    ['an ignored list that is not an array', { paths: [], ignored: 'x' }],
    ['a non-string ignored entry', { paths: [], ignored: [7] }],
  ])('US-002 AC-4: rejects a published line with %s', (_description, fields) => {
    expect(parseThreadLine(JSON.stringify({ type: 'published', sha: SHA40, specPresent: true, ...fields }))).toEqual({ bad: true });
  });

  it('US-002 AC-4: rejects a published line whose specPresent is not a boolean', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: 'yes' }))).toEqual({ bad: true });
  });

  it('US-002 AC-5: parses a publish_failed line with its reason', () => {
    expect(parseThreadLine('{"type":"publish_failed","reason":"branch_moved"}')).toEqual({ type: 'publish_failed', reason: 'branch_moved' });
  });

  it.each([
    ['an empty reason', ''],
    ['a reason longer than 64 characters', 'r'.repeat(65)],
  ])('US-002 AC-5: rejects a publish_failed line with %s', (_description, reason) => {
    expect(parseThreadLine(JSON.stringify({ type: 'publish_failed', reason }))).toEqual({ bad: true });
  });

  it('US-002 AC-6: parses a discarded line with its tipSha', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'discarded', tipSha: SHA40 }))).toEqual({ type: 'discarded', tipSha: SHA40 });
  });

  it('US-002 AC-6: rejects a discarded line whose tipSha is not hex', () => {
    expect(parseThreadLine('{"type":"discarded","tipSha":"xyz"}')).toEqual({ bad: true });
  });

  it('US-002 AC-6: rejects a discarded line with no tipSha', () => {
    expect(parseThreadLine('{"type":"discarded"}')).toEqual({ bad: true });
  });

  it('US-002 AC-6: parses a discard_failed line with its reason', () => {
    expect(parseThreadLine('{"type":"discard_failed","reason":"git_error"}')).toEqual({ type: 'discard_failed', reason: 'git_error' });
  });

  it('US-002 AC-6: rejects a discard_failed line with an empty reason', () => {
    expect(parseThreadLine('{"type":"discard_failed","reason":""}')).toEqual({ bad: true });
  });

  it('US-002 AC-7: keeps stale true on a session_started line', () => {
    expect(parseThreadLine('{"type":"session_started","resumed":false,"stale":true}')).toEqual({
      type: 'session_started', resumed: false, stale: true,
    });
  });

  it('US-002 AC-8: rejects a session_started line whose stale is false', () => {
    expect(parseThreadLine('{"type":"session_started","resumed":false,"stale":false}')).toEqual({ bad: true });
  });

  it('US-002 AC-8: rejects a session_started line whose stale is not a boolean', () => {
    expect(parseThreadLine('{"type":"session_started","resumed":false,"stale":"yes"}')).toEqual({ bad: true });
  });

  it('US-002: a session_started line without stale carries no stale key', () => {
    expect(parseThreadLine('{"type":"session_started","resumed":true}')).not.toHaveProperty('stale');
  });

  it('US-002: keeps a valid at on a write-path line and drops one that is not a date', () => {
    expect(parseThreadLine('{"type":"write_doc","at":"2026-10-15T00:00:00.000Z","path":"a.md","bytes":1}')).toEqual({
      type: 'write_doc', at: '2026-10-15T00:00:00.000Z', path: 'a.md', bytes: 1,
    });
    expect(parseThreadLine('{"type":"publish_failed","at":"garbage","reason":"git_error"}')).toEqual({
      type: 'publish_failed', reason: 'git_error',
    });
  });
});

describe('parseThreadLine published specSha256 (US-003)', () => {
  it('US-003 AC-1: keeps a 64-character lowercase hex specSha256 on a published line', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: true, specSha256: SHA64,
    }))).toEqual({
      type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: true, specSha256: SHA64,
    });
  });

  it('US-003: a legacy published line without specSha256 carries no specSha256 key', () => {
    const parsed = parseThreadLine(JSON.stringify({ type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: false }));

    expect(parsed).toEqual({ type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: false });
    expect(parsed).not.toHaveProperty('specSha256');
  });

  it('US-003 AC-4: rejects a published line whose specSha256 is xyz', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: true, specSha256: 'xyz',
    }))).toEqual({ bad: true });
  });

  it.each([
    ['an uppercase digest', 'A'.repeat(64)],
    ['a 40-character digest', 'a'.repeat(40)],
    ['a 63-character digest', 'a'.repeat(63)],
    ['a 65-character digest', 'a'.repeat(65)],
    ['an empty string', ''],
    ['a number', 7],
    ['null', null],
    ['an object', { sha: SHA64 }],
  ])('US-003 AC-4: rejects a published line whose specSha256 is %s', (_description, specSha256) => {
    expect(parseThreadLine(JSON.stringify({
      type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: true, specSha256,
    }))).toEqual({ bad: true });
  });

  it('US-003: keeps specSha256 alongside a PR outcome and the line own at', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'published', at: '2026-10-15T00:00:00.000Z', sha: SHA40, paths: ['docs/a.md'], ignored: [], specPresent: true,
      specSha256: SHA64, pr: { url: 'https://github.com/o/r/pull/7', number: 7, created: true }, repoId: 'r1',
    }))).toEqual({
      type: 'published', at: '2026-10-15T00:00:00.000Z', sha: SHA40, paths: ['docs/a.md'], ignored: [], specPresent: true,
      specSha256: SHA64, pr: { url: 'https://github.com/o/r/pull/7', number: 7, created: true }, repoId: 'r1',
    });
  });
});

describe('parseThreadLine published mock fields (mock-publish)', () => {
  const digest = 'e'.repeat(64);
  const parse = (fields: Record<string, unknown>) =>
    parseThreadLine(JSON.stringify({ type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: true, ...fields }));
  const bare = { type: 'published', sha: SHA40, paths: [], ignored: [], specPresent: true };

  it('keeps the digest of the set the runner wrote', () => {
    expect(parse({ mockSetSha256: digest })).toEqual({ ...bare, mockSetSha256: digest });
  });

  it.each(['unsupported', 'fetch_failed', 'checksum_mismatch', 'unsafe_path', 'not_committed', 'too_many_paths', 'write_failed'])(
    'keeps the skip reason %s beside the digest of the set it was for', (mockSkip) => {
      expect(parse({ mockSetSha256: digest, mockSkip })).toEqual({ ...bare, mockSetSha256: digest, mockSkip });
    });

  it.each([
    ['a reason without a digest', { mockSkip: 'fetch_failed' }],
    ['a short digest', { mockSetSha256: 'e'.repeat(63) }],
    ['an uppercase digest', { mockSetSha256: 'E'.repeat(64) }],
    ['a null digest', { mockSetSha256: null }],
    ['an unknown reason', { mockSetSha256: digest, mockSkip: 'because' }],
    ['a reason that is not a string', { mockSetSha256: digest, mockSkip: 1 }],
    ['an inherited property as a reason', { mockSetSha256: digest, mockSkip: 'toString' }],
    ['a null reason', { mockSetSha256: digest, mockSkip: null }],
    ['a malformed digest beside a reason', { mockSetSha256: 'x', mockSkip: 'fetch_failed' }],
  ])('keeps the line and neither field for %s', (_name, fields) => {
    expect(parse(fields)).toEqual(bare);
  });
});
