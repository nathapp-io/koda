import { createHash } from 'node:crypto';
import { EMPTY_MOCK_SET_SHA256, mockSetOf, mocksAhead } from './mock-set';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const ref = (slug: string, over: Partial<{ id: string; version: number; sha256: string; bytes: number }> = {}) => ({
  id: `id-${slug}`, slug, version: 1, sha256: sha(slug), bytes: 10, ...over,
});

describe('mockSetOf (mock-publish)', () => {
  it('digests one `slug TAB sha256 LF` line per mock, sorted by slug', () => {
    const set = mockSetOf([ref('b'), ref('a-2'), ref('a')]);
    expect(set.mocks.map((mock) => mock.slug)).toEqual(['a', 'a-2', 'b']);
    expect(set.sha256).toBe(sha(`a\t${sha('a')}\na-2\t${sha('a-2')}\nb\t${sha('b')}\n`));
  });

  it('does not depend on the order of the input and does not reorder it in place', () => {
    const input = [ref('b'), ref('a')];
    expect(mockSetOf(input)).toEqual(mockSetOf([ref('a'), ref('b')]));
    expect(input.map((mock) => mock.slug)).toEqual(['b', 'a']);
  });

  it('names the empty set with the digest of the empty text', () => {
    expect(EMPTY_MOCK_SET_SHA256).toBe(sha(''));
    expect(mockSetOf([])).toEqual({ sha256: EMPTY_MOCK_SET_SHA256, mocks: [] });
  });

  it('gives the same digest to identical bytes under a new version', () => {
    expect(mockSetOf([ref('a', { version: 2 })]).sha256).toBe(mockSetOf([ref('a')]).sha256);
    expect(mockSetOf([ref('a', { sha256: sha('other') })]).sha256).not.toBe(mockSetOf([ref('a')]).sha256);
  });
});

describe('mocksAhead (mock-publish)', () => {
  const one = mockSetOf([ref('a')]).sha256;
  const older = mockSetOf([ref('b')]).sha256;
  const worktree = (published: string | null, skipped: string | null = null) => ({
    publishedMockSetSha256: published, mockSkipSetSha256: skipped,
  });

  it('reads a never-published worktree as holding the empty set', () => {
    expect(mocksAhead(EMPTY_MOCK_SET_SHA256, worktree(null))).toBe(false);
    expect(mocksAhead(one, worktree(null))).toBe(true);
  });

  it('is false for the published set and true once the set differs from it', () => {
    expect(mocksAhead(one, worktree(one))).toBe(false);
    expect(mocksAhead(EMPTY_MOCK_SET_SHA256, worktree(one))).toBe(true);
  });

  it('is false for the set a publish skipped and true for a newer one', () => {
    expect(mocksAhead(one, worktree(null, one))).toBe(false);
    expect(mocksAhead(one, worktree(null, older))).toBe(true);
  });
});
