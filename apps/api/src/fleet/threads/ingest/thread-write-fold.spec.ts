import { writeLinePatch, type WriteFoldState } from './thread-write-fold';
import type { WriteLine } from './thread-write-fold';

const SHA = 'c'.repeat(40);
const CTX = { jobId: 'J', at: '2026-10-15T01:00:00.000Z' };
const EMPTY: WriteFoldState = { writtenPaths: [] };

describe('writeLinePatch (US-002)', () => {
  it('US-002 AC-10: a write_doc line on a thread already holding 200 paths returns a patch with no writtenPaths key', () => {
    const writtenPaths = Array.from({ length: 200 }, (_, i) => `d${i}.md`);
    const patch = writeLinePatch({ writtenPaths }, { type: 'write_doc', path: 'new.md', bytes: 1 }, CTX);
    expect(patch).not.toHaveProperty('writtenPaths');
  });

  it('US-002 AC-10: a write_doc line for a 201st distinct path is dropped, not appended', () => {
    const writtenPaths = Array.from({ length: 200 }, (_, i) => `d${i}.md`);
    const patch = writeLinePatch({ writtenPaths }, { type: 'write_doc', path: 'd200.md', bytes: 1 }, CTX);
    expect(patch).toEqual({});
  });

  it('US-002 AC-10: a write_doc line for a path already held at the 200 cap leaves writtenPaths unchanged', () => {
    const writtenPaths = Array.from({ length: 200 }, (_, i) => `d${i}.md`);
    const patch = writeLinePatch({ writtenPaths }, { type: 'write_doc', path: 'd7.md', bytes: 1 }, CTX);
    expect(patch).not.toHaveProperty('writtenPaths');
  });

  it('US-002: a write_doc line below the cap appends its path', () => {
    const patch = writeLinePatch({ writtenPaths: ['docs/a.md'] }, { type: 'write_doc', path: 'docs/b.md', bytes: 3 }, CTX);
    expect(patch).toEqual({ writtenPaths: ['docs/a.md', 'docs/b.md'] });
  });

  it('US-002: a write_doc line for a path already present leaves writtenPaths unchanged', () => {
    const patch = writeLinePatch({ writtenPaths: ['docs/a.md'] }, { type: 'write_doc', path: 'docs/a.md', bytes: 3 }, CTX);
    expect(patch).not.toHaveProperty('writtenPaths');
  });

  it('US-002: a published line sets the sha, specPublished, empties writtenPaths and records lastWrite', () => {
    const patch = writeLinePatch(
      { writtenPaths: ['docs/a.md'] },
      { type: 'published', sha: SHA, paths: ['docs/a.md'], ignored: [], specPresent: true },
      CTX,
    );
    expect(patch).toEqual({
      publishedSha: SHA, specPublished: true, writtenPaths: [], publishedSpecSha256: null,
      lastWrite: { kind: 'published', jobId: 'J', at: CTX.at, sha: SHA, paths: ['docs/a.md'], ignored: [] },
    });
  });

  it('US-003 AC-10: a legacy published line without specSha256 adds only publishedSpecSha256 null to the patch', () => {
    const patch = writeLinePatch(
      { writtenPaths: ['docs/a.md'] },
      { type: 'published', sha: SHA, paths: ['docs/a.md'], ignored: [], specPresent: true },
      CTX,
    );
    expect(patch).toEqual({
      publishedSha: SHA, specPublished: true, writtenPaths: [], publishedSpecSha256: null,
      lastWrite: { kind: 'published', jobId: 'J', at: CTX.at, sha: SHA, paths: ['docs/a.md'], ignored: [] },
    });
  });

  it('US-003: a published line carrying specSha256 sets publishedSpecSha256 to it', () => {
    const specSha256 = 'e'.repeat(64);
    const patch = writeLinePatch(
      EMPTY,
      { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true, specSha256 },
      CTX,
    );
    expect(patch).toEqual({
      publishedSha: SHA, specPublished: true, writtenPaths: [], publishedSpecSha256: specSha256,
      lastWrite: { kind: 'published', jobId: 'J', at: CTX.at, sha: SHA, paths: [], ignored: [] },
    });
  });

  it('US-003: a published line with specPresent false and no hash clears publishedSpecSha256', () => {
    const patch = writeLinePatch(EMPTY, { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: false }, CTX);
    expect(patch).toMatchObject({ publishedSpecSha256: null, specPublished: false });
  });

  it('US-002 AC-1: published PR metadata sets URL and number and clears the prior error', () => {
    const patch = writeLinePatch(EMPTY, { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true,
      pr: { url: 'https://github.com/o/r/pull/7', number: 7, created: true } }, CTX);
    expect(patch).toMatchObject({ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, prError: null });
  });

  it('US-016: a published PR error preserves its detail in lastWrite for the thread response', () => {
    const patch = writeLinePatch(EMPTY, { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true,
      pr: { error: 'pr_failed', detail: 'forge returned https://example.test/failure' } }, CTX);
    expect(patch.lastWrite).toEqual({
      kind: 'published', jobId: 'J', at: CTX.at, sha: SHA, paths: [], ignored: [],
      pr: { error: 'pr_failed', detail: 'forge returned https://example.test/failure' },
    });
  });

  it('US-002 AC-2: published PR errors set only prError', () => {
    const patch = writeLinePatch(EMPTY, { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true,
      pr: { error: 'push_rejected' } }, CTX);
    expect(patch).toMatchObject({ prError: 'push_rejected' });
    expect(patch).not.toHaveProperty('prUrl');
    expect(patch).not.toHaveProperty('prNumber');
  });

  it('US-002 AC-3: published lines without PR metadata do not touch PR state', () => {
    const patch = writeLinePatch(EMPTY, { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true }, CTX);
    for (const key of ['prUrl', 'prNumber', 'prError']) expect(patch).not.toHaveProperty(key);
  });

  it('US-002: a publish_failed line sets lastWrite and leaves writtenPaths and the sha alone', () => {
    const patch = writeLinePatch(EMPTY, { type: 'publish_failed', reason: 'branch_moved' }, CTX);
    expect(patch).toEqual({ lastWrite: { kind: 'publish_failed', jobId: 'J', at: CTX.at, reason: 'branch_moved' } });
  });

  it('US-016: a discarded line empties writtenPaths, records the tip as sha and clears the checkout stale flag', () => {
    const patch = writeLinePatch({ writtenPaths: ['docs/a.md'] }, { type: 'discarded', tipSha: SHA }, CTX);
    expect(patch).toEqual({
      writtenPaths: [],
      lastWrite: { kind: 'discarded', jobId: 'J', at: CTX.at, sha: SHA },
      stale: false,
    });
  });

  it('US-016: the patch is the worktree own and carries no session key on any write line', () => {
    for (const line of [
      { type: 'write_doc', path: 'docs/a.md', bytes: 1 },
      { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true },
      { type: 'publish_failed', reason: 'git_error' },
      { type: 'discarded', tipSha: SHA },
      { type: 'discard_failed', reason: 'git_error' },
    ] as WriteLine[]) {
      expect(writeLinePatch(EMPTY, line, CTX)).not.toHaveProperty('session');
    }
  });

  it('US-002: a discard_failed line sets lastWrite and nothing else', () => {
    const patch = writeLinePatch(EMPTY, { type: 'discard_failed', reason: 'git_error' }, CTX);
    expect(patch).toEqual({ lastWrite: { kind: 'discard_failed', jobId: 'J', at: CTX.at, reason: 'git_error' } });
  });

  it("US-002: a write-path line's own at wins over the fold clock", () => {
    const line: WriteLine = { type: 'publish_failed', at: '2026-01-01T00:00:00.000Z', reason: 'git_error' };
    expect(writeLinePatch(EMPTY, line, CTX)).toEqual({
      lastWrite: { kind: 'publish_failed', jobId: 'J', at: '2026-01-01T00:00:00.000Z', reason: 'git_error' },
    });
  });

  // worktree-cleanup US-002: a new PR number starts with no state, so the previous PR's state never judges it.
  it('US-002 AC-10: a published line for a different PR number resets prState and prHeadSha with the new number', () => {
    const patch = writeLinePatch(
      { writtenPaths: [], prNumber: 7 },
      { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true, pr: { url: 'https://github.com/o/r/pull/9', number: 9, created: true } },
      CTX,
    );
    expect(patch).toMatchObject({ prNumber: 9, prState: null, prHeadSha: null });
  });

  it('US-002: a published line for the same PR number leaves the stored PR state and head alone', () => {
    const patch = writeLinePatch(
      { writtenPaths: [], prNumber: 7 },
      { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true, pr: { url: 'https://github.com/o/r/pull/7', number: 7, created: false } },
      CTX,
    );
    expect(patch).toMatchObject({ prNumber: 7 });
    expect(patch).not.toHaveProperty('prState');
    expect(patch).not.toHaveProperty('prHeadSha');
  });

  it('US-002: a published line carrying no PR leaves the stored PR state and head alone', () => {
    const patch = writeLinePatch(
      { writtenPaths: [], prNumber: 7 },
      { type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true },
      CTX,
    );
    expect(patch).not.toHaveProperty('prState');
    expect(patch).not.toHaveProperty('prHeadSha');
  });
});

describe('writeLinePatch mock set (mock-publish)', () => {
  const sent = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const published = (fields: Partial<Extract<WriteLine, { type: 'published' }>> = {}): WriteLine =>
    ({ type: 'published', sha: SHA, paths: [], ignored: [], specPresent: true, ...fields });
  const mockKeys = ['publishedMockSetSha256', 'mockSkipReason', 'mockSkipSetSha256'];
  const mockPart = (state: WriteFoldState, line: WriteLine) =>
    Object.fromEntries(Object.entries(writeLinePatch(state, line, CTX)).filter(([key]) => mockKeys.includes(key)));
  const state = (mockSet: WriteFoldState['mockSet']): WriteFoldState => ({ writtenPaths: [], mockSet });

  it('records a committed set that was sent and clears both skip columns', () => {
    expect(mockPart(state({ sent: [other, sent] }), published({ mockSetSha256: sent })))
      .toEqual({ publishedMockSetSha256: sent, mockSkipReason: null, mockSkipSetSha256: null });
  });

  it('records a skip against the digest the line names', () => {
    expect(mockPart(state({ sent: [other, sent] }), published({ mockSetSha256: sent, mockSkip: 'fetch_failed' })))
      .toEqual({ mockSkipReason: 'fetch_failed', mockSkipSetSha256: sent });
  });

  it.each([
    ['a digest that was not sent', state({ sent: [sent] })],
    ['a digest when no set was sent', state({ unsent: sent })],
    ['a digest when nothing is known of the publish', state(undefined)],
  ])('changes nothing for %s', (_name, held) => {
    expect(mockPart(held, published({ mockSetSha256: other }))).toEqual({});
    expect(mockPart(held, published({ mockSetSha256: other, mockSkip: 'fetch_failed' }))).toEqual({});
  });

  it('records unsupported for a set the runner could not be sent', () => {
    expect(mockPart(state({ unsent: sent }), published()))
      .toEqual({ mockSkipReason: 'unsupported', mockSkipSetSha256: sent });
  });

  it('leaves the three columns alone for a line with neither field', () => {
    expect(mockPart(state({ sent: [sent] }), published())).toEqual({});
    expect(mockPart(state(undefined), published())).toEqual({});
  });
});
