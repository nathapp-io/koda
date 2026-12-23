import { EMPTY_MOCK_SET_SHA256, mockSetOf } from './mock-set';
import { MOCK_LIMITS } from './mock-rules';
import { planPublishMocks } from './publish-mocks';

const ref = (slug: string) => ({ id: `id-${slug}`, slug, version: 1, sha256: 'a'.repeat(64), bytes: 10 });
const plan = (over: Partial<Parameters<typeof planPublishMocks>[0]> = {}) =>
  planPublishMocks({ approved: [ref('inbox')], publishedMockSetSha256: null, supported: true, ...over });

describe('planPublishMocks (mock-publish)', () => {
  it('sends the set to a runner that takes mocks', () => {
    const set = mockSetOf([ref('inbox')]);
    expect(plan()).toEqual({ sha256: set.sha256, mocks: set });
  });

  it('keeps only the digest for a runner that does not', () => {
    expect(plan({ supported: false })).toEqual({ sha256: mockSetOf([ref('inbox')]).sha256, mocks: null });
  });

  it('plans nothing for a thread with no mocks on a worktree that never had any', () => {
    expect(plan({ approved: [] })).toBeNull();
    expect(plan({ approved: [], supported: false })).toBeNull();
  });

  it('sends the empty set to a worktree that published a set before, so the files are removed', () => {
    expect(plan({ approved: [], publishedMockSetSha256: 'b'.repeat(64) }))
      .toEqual({ sha256: EMPTY_MOCK_SET_SHA256, mocks: { sha256: EMPTY_MOCK_SET_SHA256, mocks: [] } });
    expect(plan({ approved: [], publishedMockSetSha256: 'b'.repeat(64), supported: false }))
      .toEqual({ sha256: EMPTY_MOCK_SET_SHA256, mocks: null });
  });

  it('records nothing for a runner without mocks when the set is already published', () => {
    expect(plan({ supported: false, publishedMockSetSha256: mockSetOf([ref('inbox')]).sha256 })).toBeNull();
    expect(plan({ supported: false, approved: [], publishedMockSetSha256: EMPTY_MOCK_SET_SHA256 })).toBeNull();
  });

  it('sends the set again when it is the published one', () => {
    const set = mockSetOf([ref('inbox')]);
    expect(plan({ publishedMockSetSha256: set.sha256 })).toEqual({ sha256: set.sha256, mocks: set });
  });

  // No size limit applies to a command or ASSIGN payload; this pins what the largest set adds to one.
  it('adds under 48 KiB to a payload for the most mocks a thread can hold', () => {
    const approved = Array.from({ length: MOCK_LIMITS.activePerThread }, (_, i) => ({
      id: `c${String(i).padStart(24, '0')}`, slug: `${'s'.repeat(56)}-${String(i).padStart(3, '0')}`,
      version: 2_147_483_647, sha256: 'a'.repeat(64), bytes: MOCK_LIMITS.maxBytes,
    }));
    const bytes = Buffer.byteLength(JSON.stringify(plan({ approved })?.mocks), 'utf8');
    expect(approved[0]?.slug).toHaveLength(60);
    expect(bytes).toBe(43487);
    expect(bytes).toBeLessThan(48 * 1024);
  });
});
