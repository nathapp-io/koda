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
      createdAt: new Date('2026-10-14T00:00:00.000Z'), updatedAt: new Date('2026-10-15T00:00:00.000Z'),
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
});
