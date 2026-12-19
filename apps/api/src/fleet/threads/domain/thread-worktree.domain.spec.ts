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
    latestSpecVersion: null, latestSpecSha256: null, publishedSpecSha256: null,
    // worktree-cleanup US-002: PR state and removal columns, unset on a live checkout.
    prState: null, removedAt: null, removedReason: null,
    createdAt: new Date('2026-10-14T00:00:00.000Z'), updatedAt: new Date('2026-10-15T00:00:00.000Z'),
    repo: { owner: 'acme', name: 'app' }, ...over,
  });

  it('names the repository owner/name and keeps every stored column', () => {
    expect(mapThreadWorktree(row())).toEqual({
      id: 'tw1', threadId: 'T', repoId: 'R', repo: 'acme/app', feature: 'f', baseRef: 'trunk',
      specPath: '.nax/features/f/spec.md', writtenPaths: ['a.md'], publishedSha: 's1', specPublished: true,
      lastWrite: { kind: 'published', jobId: 'j1', at: '2026-10-15T00:00:00.000Z', sha: 's1', paths: ['a.md'], ignored: [] },
      stale: true, prUrl: 'https://github.com/acme/app/pull/7', prNumber: 7, prError: null,
      prRequestedById: 'U', prRequestedByType: 'USER', prReviewJobId: 'j2', prReviewError: null,
      latestSpecVersion: null, latestSpecSha256: null, publishedSpecSha256: null,
      prState: null, removedAt: null, removedReason: null, unpublished: true, specRefusal: null,
      createdAt: new Date('2026-10-14T00:00:00.000Z'), updatedAt: new Date('2026-10-15T00:00:00.000Z'),
    });
  });

  /**
   * thread-spec-panel-flow US-002: the three spec-version columns every thread read now carries are passed through
   * as stored — null on a worktree with no draft and no published-spec hash — and nothing else about the record
   * changes for a row that carries them.
   */
  it('AC-18: maps the three spec-version columns through, null on the existing row fixture', () => {
    const mapped = mapThreadWorktree(row());
    expect(mapped.latestSpecVersion).toBeNull();
    expect(mapped.latestSpecSha256).toBeNull();
    expect(mapped.publishedSpecSha256).toBeNull();
    expect(mapped).toEqual({
      id: 'tw1', threadId: 'T', repoId: 'R', repo: 'acme/app', feature: 'f', baseRef: 'trunk',
      specPath: '.nax/features/f/spec.md', writtenPaths: ['a.md'], publishedSha: 's1', specPublished: true,
      lastWrite: { kind: 'published', jobId: 'j1', at: '2026-10-15T00:00:00.000Z', sha: 's1', paths: ['a.md'], ignored: [] },
      stale: true, prUrl: 'https://github.com/acme/app/pull/7', prNumber: 7, prError: null,
      prRequestedById: 'U', prRequestedByType: 'USER', prReviewJobId: 'j2', prReviewError: null,
      latestSpecVersion: null, latestSpecSha256: null, publishedSpecSha256: null,
      prState: null, removedAt: null, removedReason: null, unpublished: true, specRefusal: null,
      createdAt: new Date('2026-10-14T00:00:00.000Z'), updatedAt: new Date('2026-10-15T00:00:00.000Z'),
    });
  });

  it('AC-18: passes a stored draft version, its hash and the published-spec hash through unchanged', () => {
    const mapped = mapThreadWorktree(row({
      latestSpecVersion: 3, latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'b'.repeat(64),
    }));
    expect(mapped.latestSpecVersion).toBe(3);
    expect(mapped.latestSpecSha256).toBe('a'.repeat(64));
    expect(mapped.publishedSpecSha256).toBe('b'.repeat(64));
    expect(mapped.publishedSha).toBe('s1');
  });

  it('AC-1: maps a stored spec refusal with its reason, byte count, and ISO instant', () => {
    expect(mapThreadWorktree(row({
      specRefusalReason: 'too_large', specRefusalBytes: 300000,
      specRefusedAt: new Date('2026-12-19T08:00:00.000Z'),
    })).specRefusal).toEqual({ reason: 'too_large', bytes: 300000, at: '2026-12-19T08:00:00.000Z' });
  });

  it('AC-2: maps null refusal columns to null', () => {
    expect(mapThreadWorktree(row({ specRefusalReason: null, specRefusalBytes: null, specRefusedAt: null })).specRefusal).toBeNull();
  });

  it('AC-3: maps absent refusal columns to null', () => {
    expect(mapThreadWorktree(row()).specRefusal).toBeNull();
  });

  it('AC-4: ignores an unknown refusal reason', () => {
    expect(mapThreadWorktree(row({
      specRefusalReason: 'bogus', specRefusalBytes: 12, specRefusedAt: new Date('2026-12-19T08:00:00.000Z'),
    })).specRefusal).toBeNull();
  });

  it('AC-5: does not expose raw refusal persistence columns', () => {
    const mapped = mapThreadWorktree(row({
      specRefusalReason: 'too_large', specRefusalBytes: 12, specRefusedAt: new Date('2026-12-19T08:00:00.000Z'),
    }));
    expect(mapped).not.toHaveProperty('specRefusalReason');
    expect(mapped).not.toHaveProperty('specRefusalBytes');
    expect(mapped).not.toHaveProperty('specRefusedAt');
  });

  it('AC-7: preserves every existing row field while adding a null refusal', () => {
    expect(mapThreadWorktree(row()).specRefusal).toBeNull();
    expect(mapThreadWorktree(row())).toMatchObject({
      repo: 'acme/app', lastWrite: { kind: 'published', jobId: 'j1' }, publishedSha: 's1',
      publishedSpecSha256: null, removedAt: null, removedReason: null, unpublished: true,
    });
  });

  it('answers repo null and lastWrite null for a row that carries neither', () => {
    const mapped = mapThreadWorktree(row({ repo: null, lastWrite: null }));
    expect(mapped.repo).toBeNull();
    expect(mapped.lastWrite).toBeNull();
  });

  it('does not leak the joined repository object or a raw JSON lastWrite', () => {
    const mapped = mapThreadWorktree(row());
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
      latestSpecVersion: 4, latestSpecSha256: 'c'.repeat(64), publishedSpecSha256: 'd'.repeat(64),
      prState: 'merged', removedAt, removedReason: 'pr_done',
      createdAt: new Date('2026-10-14T01:00:00.000Z'), updatedAt: new Date('2026-10-15T02:00:00.000Z'),
      repo: { owner: 'acme', name: 'app' },
    }));

    expect(mapped).toEqual({
      id: 'tw9', threadId: 'T9', repoId: 'R9', repo: 'acme/app', feature: 'auth', baseRef: 'develop',
      specPath: '.nax/features/auth/spec.md', writtenPaths: ['docs/a.md'], publishedSha: 's9', specPublished: true,
      lastWrite, stale: true, prUrl: 'https://github.com/acme/app/pull/9', prNumber: 9, prError: 'boom',
      prRequestedById: 'U9', prRequestedByType: 'AGENT', prReviewJobId: 'j10', prReviewError: null,
      latestSpecVersion: 4, latestSpecSha256: 'c'.repeat(64), publishedSpecSha256: 'd'.repeat(64),
      prState: 'merged', removedAt: '2026-10-16T12:00:00.000Z', removedReason: 'pr_done', unpublished: false, specRefusal: null,
      createdAt: new Date('2026-10-14T01:00:00.000Z'), updatedAt: new Date('2026-10-15T02:00:00.000Z'),
    });
  });

  it('US-004: keeps an idle removal with its ISO timestamp', () => {
    const mapped = mapThreadWorktree(row({ removedAt: new Date('2026-10-17T00:00:00.000Z'), removedReason: 'idle' }));
    expect(mapped.removedAt).toBe('2026-10-17T00:00:00.000Z');
    expect(mapped.removedReason).toBe('idle');
  });

  it('US-004 AC-9: a live worktree with written paths has unpublished work', () => {
    expect(mapThreadWorktree(row({ writtenPaths: ['docs/a.md'], removedAt: null })).unpublished).toBe(true);
  });

  it('US-004 AC-10: a live worktree with no written paths and equal spec hashes has no unpublished work', () => {
    const mapped = mapThreadWorktree(row({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'a'.repeat(64), removedAt: null,
    }));
    expect(mapped.unpublished).toBe(false);
  });

  it('US-004: a live worktree whose draft hash differs from the published spec hash has unpublished work', () => {
    expect(mapThreadWorktree(row({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'b'.repeat(64), removedAt: null,
    })).unpublished).toBe(true);
  });

  it('US-004: a live worktree with a draft and no published spec hash has unpublished work', () => {
    expect(mapThreadWorktree(row({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: null, removedAt: null,
    })).unpublished).toBe(true);
  });

  it('US-004: a removed worktree never has unpublished work, even with written paths or a newer draft', () => {
    expect(mapThreadWorktree(row({
      writtenPaths: ['docs/a.md'], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: null,
      removedAt: new Date('2026-10-17T00:00:00.000Z'), removedReason: 'idle',
    })).unpublished).toBe(false);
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
    removedAt: null as Date | null, ...over,
  });

  it('AC-1: a live worktree with written paths has unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({ writtenPaths: ['docs/a.md'], removedAt: null }))).toBe(true);
  });

  it('AC-2: a live worktree with no written paths whose draft hash differs from the published hash has unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({ writtenPaths: [], latestSpecSha256: 'a', publishedSpecSha256: 'b' }))).toBe(true);
  });

  it('AC-3: a worktree with no written paths and no draft has no unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({ writtenPaths: [], latestSpecSha256: null }))).toBe(false);
  });

  it('AC-4: a removed worktree has no unpublished work, even with written paths', () => {
    expect(worktreeHasUnpublishedWork(fields({
      writtenPaths: ['docs/a.md'], removedAt: new Date('2026-10-17T00:00:00.000Z'),
    }))).toBe(false);
  });

  it('a removed worktree with a newer draft has no unpublished work either', () => {
    expect(worktreeHasUnpublishedWork(fields({
      latestSpecSha256: 'a', publishedSpecSha256: 'b', removedAt: new Date('2026-10-17T00:00:00.000Z'),
    }))).toBe(false);
  });

  it('a live worktree whose draft hash equals the published hash has no unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'a'.repeat(64),
    }))).toBe(false);
  });

  it('a live worktree with a draft and no published spec hash has unpublished work', () => {
    expect(worktreeHasUnpublishedWork(fields({
      writtenPaths: [], latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: null,
    }))).toBe(true);
  });
});
