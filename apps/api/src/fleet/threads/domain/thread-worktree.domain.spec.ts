import { mapThreadWorktree, THREAD_WITH_WORKTREES, worktreeHasUnpublishedWork, type ThreadWorktreeRow } from './thread-worktree.domain';

/**
 * thread-grow-in-place US-002 — the worktree mapping every thread read answers: the repository as `owner/name`, the
 * stored write state passed through, and the shared include that loads both in the thread's own query.
 */
describe('thread-worktree domain mapping (US-002)', () => {
  const row = (over: Partial<ThreadWorktreeRow> = {}): ThreadWorktreeRow => ({
    id: 'tw1', threadId: 'T', repoId: 'R', feature: 'f', baseRef: 'trunk', specPath: '.nax/features/f/spec.md',
    writtenPaths: ['a.md'], publishedSha: 's1', specPublished: true,
    lastWrite: { kind: 'published', jobId: 'j1', at: '2026-10-15T00:00:00.000Z', sha: 's1', paths: ['a.md'], ignored: [] },
    stale: true, prUrl: 'https://github.com/acme/app/pull/7', prNumber: 7, prError: null,
    prRequestedById: 'U', prRequestedByType: 'USER', prReviewJobId: 'j2', prReviewError: null,
    // thread-spec-panel-flow US-002: a worktree with no uploaded draft and no published-spec hash.
    latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null, publishedSpecSha256: null,
    // worktree-cleanup US-002: PR state and removal columns, unset on a live checkout.
    prState: null, removedAt: null, removedReason: null,
    // mock-publish: nothing published or skipped yet.
    publishedMockSetSha256: null, mockSkipReason: null, mockSkipSetSha256: null,
    createdAt: new Date('2026-10-14T00:00:00.000Z'), updatedAt: new Date('2026-10-15T00:00:00.000Z'),
    repo: { owner: 'acme', name: 'app' }, ...over,
  });

  it.each([
    ['none', 'none'], ['changes', 'changes'], [null, null], ['maybe', null],
  ])('answers a stored UI impact of %s as %s', (stored, expected) => {
    expect(mapThreadWorktree(row({ latestSpecVersion: 1, latestSpecUiImpact: stored }), null).latestSpecUiImpact).toBe(expected);
  });

  it('answers no UI impact before the first draft, whatever a reopened row kept', () => {
    expect(mapThreadWorktree(row({ latestSpecVersion: null, latestSpecUiImpact: 'changes' }), null).latestSpecUiImpact).toBeNull();
  });

  describe('uiMockGap (mock-flow-checks)', () => {
    const published = 'a'.repeat(64);
    const spec = (over: Record<string, unknown> = {}) =>
      row({ publishedSpecSha256: published, latestSpecSha256: published, latestSpecUiImpact: 'changes', ...over });

    it('reads the latest draft\'s UI impact when it is the published spec', () => {
      expect(mapThreadWorktree(spec(), null).uiMockGap).toBe('changes');
      expect(mapThreadWorktree(spec({ latestSpecUiImpact: 'none' }), null).uiMockGap).toBeNull();
    });

    it('reads the looked-up impact of the published draft when a newer one exists', () => {
      const newer = spec({ latestSpecSha256: 'b'.repeat(64), latestSpecUiImpact: 'changes' });

      expect(mapThreadWorktree(newer, null, 'none').uiMockGap).toBeNull();
      expect(mapThreadWorktree(newer, null, null).uiMockGap).toBe('undeclared');
    });

    it('is null once a mock is committed', () => {
      expect(mapThreadWorktree(spec({ publishedMockSetSha256: 'c'.repeat(64) }), null).uiMockGap).toBeNull();
    });

    it('is null for a removed worktree and one with no published spec', () => {
      expect(mapThreadWorktree(spec({ removedAt: new Date(0), removedReason: 'idle' }), null).uiMockGap).toBeNull();
      expect(mapThreadWorktree(spec({ specPublished: false }), null).uiMockGap).toBeNull();
    });
  });

  describe('mockRefsUnnamed (#765)', () => {
    const path = '.nax/features/f/mocks/inbox.html';

    it('answers the paths the read looked up, and none where it looked up nothing', () => {
      expect(mapThreadWorktree(row(), null, null, [path]).mockRefsUnnamed).toEqual([path]);
      expect(mapThreadWorktree(row(), null).mockRefsUnnamed).toEqual([]);
    });

    it('is empty for a removed worktree', () => {
      expect(mapThreadWorktree(row({ removedAt: new Date(0), removedReason: 'idle' }), null, null, [path]).mockRefsUnnamed).toEqual([]);
    });
  });

  it('names the repository owner/name and keeps every stored column', () => {
    expect(mapThreadWorktree(row(), null)).toEqual({
      id: 'tw1', threadId: 'T', repoId: 'R', repo: 'acme/app', feature: 'f', baseRef: 'trunk',
      specPath: '.nax/features/f/spec.md', writtenPaths: ['a.md'], publishedSha: 's1', specPublished: true,
      lastWrite: { kind: 'published', jobId: 'j1', at: '2026-10-15T00:00:00.000Z', sha: 's1', paths: ['a.md'], ignored: [] },
      stale: true, prUrl: 'https://github.com/acme/app/pull/7', prNumber: 7, prError: null,
      prRequestedById: 'U', prRequestedByType: 'USER', prReviewJobId: 'j2', prReviewError: null,
      latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null, publishedSpecSha256: null,
      prState: null, removedAt: null, removedReason: null, unpublished: true, specRefusal: null,
      mocksAhead: false, mockSkipReason: null,
      uiMockGap: 'undeclared', mockRefsUnnamed: [],
      createdAt: new Date('2026-10-14T00:00:00.000Z'), updatedAt: new Date('2026-10-15T00:00:00.000Z'),
    });
  });

  /**
   * thread-spec-panel-flow US-002: the three spec-version columns every thread read now carries are passed through
   * as stored — null on a worktree with no draft and no published-spec hash — and nothing else about the record
   * changes for a row that carries them.
   */
  it('AC-18: maps the three spec-version columns through, null on the existing row fixture', () => {
    const mapped = mapThreadWorktree(row(), null);
    expect(mapped.latestSpecVersion).toBeNull();
    expect(mapped.latestSpecSha256).toBeNull();
    expect(mapped.publishedSpecSha256).toBeNull();
    expect(mapped).toEqual({
      id: 'tw1', threadId: 'T', repoId: 'R', repo: 'acme/app', feature: 'f', baseRef: 'trunk',
      specPath: '.nax/features/f/spec.md', writtenPaths: ['a.md'], publishedSha: 's1', specPublished: true,
      lastWrite: { kind: 'published', jobId: 'j1', at: '2026-10-15T00:00:00.000Z', sha: 's1', paths: ['a.md'], ignored: [] },
      stale: true, prUrl: 'https://github.com/acme/app/pull/7', prNumber: 7, prError: null,
      prRequestedById: 'U', prRequestedByType: 'USER', prReviewJobId: 'j2', prReviewError: null,
      latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null, publishedSpecSha256: null,
      prState: null, removedAt: null, removedReason: null, unpublished: true, specRefusal: null,
      mocksAhead: false, mockSkipReason: null,
      uiMockGap: 'undeclared', mockRefsUnnamed: [],
      createdAt: new Date('2026-10-14T00:00:00.000Z'), updatedAt: new Date('2026-10-15T00:00:00.000Z'),
    });
  });

  it('AC-18: passes a stored draft version, its hash and the published-spec hash through unchanged', () => {
    const mapped = mapThreadWorktree(row({
      latestSpecVersion: 3, latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'b'.repeat(64),
    }), null);
    expect(mapped.latestSpecVersion).toBe(3);
    expect(mapped.latestSpecSha256).toBe('a'.repeat(64));
    expect(mapped.publishedSpecSha256).toBe('b'.repeat(64));
    expect(mapped.publishedSha).toBe('s1');
  });

  it('AC-1: maps a stored spec refusal with its reason, byte count, and ISO instant', () => {
    expect(mapThreadWorktree(row({
      specRefusalReason: 'too_large', specRefusalBytes: 300000,
      specRefusedAt: new Date('2026-12-19T08:00:00.000Z'),
    }), null).specRefusal).toEqual({ reason: 'too_large', bytes: 300000, at: '2026-12-19T08:00:00.000Z' });
  });

  it('AC-2: maps null refusal columns to null', () => {
    expect(mapThreadWorktree(row({ specRefusalReason: null, specRefusalBytes: null, specRefusedAt: null }), null).specRefusal).toBeNull();
  });

  it('AC-3: maps absent refusal columns to null', () => {
    expect(mapThreadWorktree(row(), null).specRefusal).toBeNull();
  });

  it('AC-4: ignores an unknown refusal reason', () => {
    expect(mapThreadWorktree(row({
      specRefusalReason: 'bogus', specRefusalBytes: 12, specRefusedAt: new Date('2026-12-19T08:00:00.000Z'),
    }), null).specRefusal).toBeNull();
  });

  it('AC-5: does not expose raw refusal persistence columns', () => {
    const mapped = mapThreadWorktree(row({
      specRefusalReason: 'too_large', specRefusalBytes: 12, specRefusedAt: new Date('2026-12-19T08:00:00.000Z'),
    }), null);
    expect(mapped).not.toHaveProperty('specRefusalReason');
    expect(mapped).not.toHaveProperty('specRefusalBytes');
    expect(mapped).not.toHaveProperty('specRefusedAt');
  });

  it('AC-7: preserves every existing row field while adding a null refusal', () => {
    expect(mapThreadWorktree(row(), null).specRefusal).toBeNull();
    expect(mapThreadWorktree(row(), null)).toMatchObject({
      repo: 'acme/app', lastWrite: { kind: 'published', jobId: 'j1' }, publishedSha: 's1',
      publishedSpecSha256: null, removedAt: null, removedReason: null, unpublished: true,
    });
  });

  it('answers repo null and lastWrite null for a row that carries neither', () => {
    const mapped = mapThreadWorktree(row({ repo: null, lastWrite: null }), null);
    expect(mapped.repo).toBeNull();
    expect(mapped.lastWrite).toBeNull();
  });

  it('does not leak the joined repository object or a raw JSON lastWrite', () => {
    const mapped = mapThreadWorktree(row(), null);
    expect(mapped).not.toHaveProperty('repo.owner');
    expect(typeof mapped.repo).toBe('string');
  });

  it('the shared include loads the worktrees oldest first with the repository owner and name', () => {
    expect(THREAD_WITH_WORKTREES).toEqual({
      worktrees: {
        include: { repo: { select: { owner: true, name: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    });
  });

  /**
   * worktree-cleanup US-004 AC-13: adding the cleanup fields keeps every previously mapped value verbatim — the
   * `owner/name` repository label, the stored `lastWrite` object and each column — and maps the persistence
   * `removedAt` Date to an ISO string beside the removal reason and PR state.
   */
  it('US-004 AC-13: retains every previously mapped field when cleanup fields are added', () => {
    const lastWrite = { kind: 'published', jobId: 'j9', at: '2026-10-15T06:30:00.000Z', sha: 's9', paths: ['docs/a.md'], ignored: ['tmp'] };
    const removedAt = new Date('2026-10-16T12:00:00.000Z');
    const mapped = mapThreadWorktree(row({
      id: 'tw9', threadId: 'T9', repoId: 'R9', feature: 'auth', baseRef: 'develop',
      specPath: '.nax/features/auth/spec.md', writtenPaths: ['docs/a.md'], publishedSha: 's9', specPublished: true,
      lastWrite, stale: true, prUrl: 'https://github.com/acme/app/pull/9', prNumber: 9, prError: 'boom',
      prRequestedById: 'U9', prRequestedByType: 'AGENT', prReviewJobId: 'j10', prReviewError: null,
      latestSpecVersion: 4, latestSpecSha256: 'c'.repeat(64), latestSpecUiImpact: null, publishedSpecSha256: 'd'.repeat(64),
      prState: 'merged', removedAt, removedReason: 'pr_done',
      createdAt: new Date('2026-10-14T01:00:00.000Z'), updatedAt: new Date('2026-10-15T02:00:00.000Z'),
      repo: { owner: 'acme', name: 'app' },
    }), null);

    expect(mapped).toEqual({
      id: 'tw9', threadId: 'T9', repoId: 'R9', repo: 'acme/app', feature: 'auth', baseRef: 'develop',
      specPath: '.nax/features/auth/spec.md', writtenPaths: ['docs/a.md'], publishedSha: 's9', specPublished: true,
      lastWrite, stale: true, prUrl: 'https://github.com/acme/app/pull/9', prNumber: 9, prError: 'boom',
      prRequestedById: 'U9', prRequestedByType: 'AGENT', prReviewJobId: 'j10', prReviewError: null,
      latestSpecVersion: 4, latestSpecSha256: 'c'.repeat(64), latestSpecUiImpact: null, publishedSpecSha256: 'd'.repeat(64),
      prState: 'merged', removedAt: '2026-10-16T12:00:00.000Z', removedReason: 'pr_done', unpublished: false, specRefusal: null,
      mocksAhead: false, mockSkipReason: null,
      uiMockGap: null, mockRefsUnnamed: [],
      createdAt: new Date('2026-10-14T01:00:00.000Z'), updatedAt: new Date('2026-10-15T02:00:00.000Z'),
    });
  });

  it('US-004: keeps an idle removal with its ISO timestamp', () => {
    const mapped = mapThreadWorktree(row({ removedAt: new Date('2026-10-17T00:00:00.000Z'), removedReason: 'idle' }), null);
    expect(mapped.removedAt).toBe('2026-10-17T00:00:00.000Z');
    expect(mapped.removedReason).toBe('idle');
  });

  it('US-004 AC-9: a live worktree with written paths has unpublished work', () => {
    expect(mapThreadWorktree(row({ writtenPaths: ['docs/a.md'], removedAt: null }), null).unpublished).toBe(true);
  });

  it('US-004 AC-10: a live worktree with no written paths and equal spec hashes has no unpublished work', () => {
    const mapped = mapThreadWorktree(row({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'a'.repeat(64), removedAt: null,
    }), null);
    expect(mapped.unpublished).toBe(false);
  });

  it('US-004: a live worktree whose draft hash differs from the published spec hash has unpublished work', () => {
    expect(mapThreadWorktree(row({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'b'.repeat(64), removedAt: null,
    }), null).unpublished).toBe(true);
  });

  it('US-004: a live worktree with a draft and no published spec hash has unpublished work', () => {
    expect(mapThreadWorktree(row({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: null, removedAt: null,
    }), null).unpublished).toBe(true);
  });

  it('US-004: a removed worktree never has unpublished work, even with written paths or a newer draft', () => {
    expect(mapThreadWorktree(row({
      writtenPaths: ['docs/a.md'], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: null,
      removedAt: new Date('2026-10-17T00:00:00.000Z'), removedReason: 'idle',
    }), null).unpublished).toBe(false);
  });
});

/**
 * worktree-cleanup US-005: the named rule the archive route refuses on — a live checkout the owner has unpublished
 * work in, either because write_doc touched paths or because the newest uploaded draft is not the published spec.
 * The stored row's four columns are all it reads; the mapping above answers the same rule as `unpublished`.
 */
describe('worktreeHasUnpublishedWork (US-005)', () => {
  const fields = (over: Partial<Pick<ThreadWorktreeRow, 'writtenPaths' | 'latestSpecSha256' | 'publishedSpecSha256' | 'removedAt'>> = {}) => ({
    writtenPaths: [] as string[], latestSpecSha256: null as string | null, publishedSpecSha256: null as string | null,
    removedAt: null as Date | null, publishedMockSetSha256: null, mockSkipSetSha256: null, ...over,
  });

  it('AC-1: a live worktree with written paths has unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({ writtenPaths: ['docs/a.md'], removedAt: null }), null)).toBe(true);
  });

  it('AC-2: a live worktree with no written paths whose draft hash differs from the published hash has unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({ writtenPaths: [], latestSpecSha256: 'a', publishedSpecSha256: 'b' }), null)).toBe(true);
  });

  it('AC-3: a worktree with no written paths and no draft has no unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({ writtenPaths: [], latestSpecSha256: null }), null)).toBe(false);
  });

  it('AC-4: a removed worktree has no unpublished work, even with written paths', () => {
    expect(worktreeHasUnpublishedWork(fields({
      writtenPaths: ['docs/a.md'], removedAt: new Date('2026-10-17T00:00:00.000Z'),
    }), null)).toBe(false);
  });

  it('a removed worktree with a newer draft has no unpublished work either', () => {
    expect(worktreeHasUnpublishedWork(fields({
      latestSpecSha256: 'a', publishedSpecSha256: 'b', removedAt: new Date('2026-10-17T00:00:00.000Z'),
    }), null)).toBe(false);
  });

  it('a live worktree whose draft hash equals the published hash has no unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'a'.repeat(64),
    }), null)).toBe(false);
  });

  it('a live worktree with a draft and no published spec hash has unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: null,
    }), null)).toBe(true);
  });
});

describe('thread-worktree mock set (mock-publish)', () => {
  const current = 'c'.repeat(64);
  const older = 'd'.repeat(64);
  const row = (over: Partial<ThreadWorktreeRow> = {}): ThreadWorktreeRow => ({
    id: 'tw1', threadId: 'T', repoId: 'R', feature: 'f', baseRef: 'trunk', specPath: '.nax/features/f/spec.md',
    writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null, stale: false,
    prUrl: null, prNumber: null, prError: null, prRequestedById: null, prRequestedByType: null,
    prReviewJobId: null, prReviewError: null, latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null,
    publishedSpecSha256: null, prState: null, removedAt: null, removedReason: null,
    publishedMockSetSha256: null, mockSkipReason: null, mockSkipSetSha256: null,
    createdAt: new Date('2026-10-14T00:00:00.000Z'), updatedAt: new Date('2026-10-15T00:00:00.000Z'), ...over,
  });

  it('counts a set that is not published as mocks ahead and unpublished work', () => {
    expect(mapThreadWorktree(row(), current)).toMatchObject({ mocksAhead: true, unpublished: true, mockSkipReason: null });
    expect(worktreeHasUnpublishedWork(row(), current)).toBe(true);
  });

  it('is not ahead of the published set', () => {
    expect(mapThreadWorktree(row({ publishedMockSetSha256: current }), current))
      .toMatchObject({ mocksAhead: false, unpublished: false });
  });

  it('answers the skip reason only while the skipped set is the current one', () => {
    const skipped = row({ mockSkipReason: 'unsupported', mockSkipSetSha256: current });
    expect(mapThreadWorktree(skipped, current)).toMatchObject({ mocksAhead: false, unpublished: false, mockSkipReason: 'unsupported' });
    const stale = row({ mockSkipReason: 'unsupported', mockSkipSetSha256: older });
    expect(mapThreadWorktree(stale, current)).toMatchObject({ mocksAhead: true, mockSkipReason: null });
  });

  it('answers no skip reason when the skipped set is already published', () => {
    const published = row({ publishedMockSetSha256: current, mockSkipReason: 'fetch_failed', mockSkipSetSha256: current });
    expect(mapThreadWorktree(published, current)).toMatchObject({ mocksAhead: false, unpublished: false, mockSkipReason: null });
  });

  it('never counts a removed row', () => {
    const removed = row({ removedAt: new Date('2026-10-16T00:00:00.000Z') });
    expect(mapThreadWorktree(removed, current)).toMatchObject({ mocksAhead: false, unpublished: false });
    expect(worktreeHasUnpublishedWork(removed, current)).toBe(false);
  });

  it('answers no skip reason for a removed row', () => {
    const removed = row({
      removedAt: new Date('2026-10-16T00:00:00.000Z'), mockSkipReason: 'unsupported', mockSkipSetSha256: current,
    });
    expect(mapThreadWorktree(removed, current)).toMatchObject({ mocksAhead: false, mockSkipReason: null });
  });

  it('says nothing about mocks when the set was not read', () => {
    const published = row({ publishedMockSetSha256: current, mockSkipReason: 'unsupported', mockSkipSetSha256: current });
    expect(mapThreadWorktree(published, null)).toMatchObject({ mocksAhead: false, unpublished: false, mockSkipReason: null });
  });

  it('keeps the stored digests out of the record', () => {
    const mapped = mapThreadWorktree(row({ publishedMockSetSha256: older, mockSkipSetSha256: older }), current);
    expect(mapped).not.toHaveProperty('publishedMockSetSha256');
    expect(mapped).not.toHaveProperty('mockSkipSetSha256');
  });
});
