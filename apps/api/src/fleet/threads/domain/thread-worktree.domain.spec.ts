import { mapThreadWorktree, THREAD_WITH_WORKTREES, type ThreadWorktreeRow } from './thread-worktree.domain';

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
});
