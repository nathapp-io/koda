import { ValidationAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../../common/exceptions/conflict-app.exception';
import { resolveThreadWorktree } from './chat-thread.domain';
import type { ThreadWorktreeRecord } from './thread-worktree.domain';

const a: ThreadWorktreeRecord = {
  id: 'w1', threadId: 't1', repoId: 'r1', repo: 'acme/one', feature: 'f', baseRef: 'main',
  specPath: '.nax/features/f/spec.md', writtenPaths: [], publishedSha: null, specPublished: false,
  lastWrite: null, stale: false, prUrl: null, prNumber: null, prError: null,
  prRequestedById: null, prRequestedByType: null, prReviewJobId: null, prReviewError: null,
  latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null, publishedSpecSha256: null,
  prState: null, removedAt: null, removedReason: null, unpublished: false, mocksAhead: false, mockSkipReason: null, uiMockGap: null, mockRefsUnnamed: [],
  createdAt: new Date(), updatedAt: new Date(), specRefusal: null,
};

describe('resolveThreadWorktree', () => {
  it('AC-1: no worktrees throws threads.noWorktree conflict', () => {
    expect(() => resolveThreadWorktree([])).toThrow(ConflictAppException);
    expect(() => resolveThreadWorktree([])).toThrow(expect.objectContaining({ prefix: 'threads.noWorktree' }));
  });
  it('AC-2: unknown repository throws threads.noWorktree with repoId args', () => {
    expect(() => resolveThreadWorktree([a], 'other')).toThrow(ConflictAppException);
    expect(() => resolveThreadWorktree([a], 'other')).toThrow(expect.objectContaining({ prefix: 'threads.noWorktree', args: { repoId: 'other' } }));
  });
  it('returns the sole worktree or the explicitly addressed worktree', () => {
    const b = { ...a, id: 'w2', repoId: 'r2' };
    expect(resolveThreadWorktree([a])).toBe(a);
    expect(resolveThreadWorktree([a, b], 'r2')).toBe(b);
  });
  it('requires a repository for an ambiguous target', () => {
    expect(() => resolveThreadWorktree([a, { ...a, repoId: 'r2' }])).toThrow(ValidationAppException);
    expect(() => resolveThreadWorktree([a, { ...a, repoId: 'r2' }])).toThrow(expect.objectContaining({ prefix: 'threads.worktreeRequired', args: { reason: 'repoId' } }));
  });
});

/**
 * worktree-cleanup US-004: a removed row stays listed for history but resolves to nothing — a route addressing it
 * answers 409 `threads.noWorktree` exactly as if the thread had no worktree on that repository.
 */
describe('resolveThreadWorktree with removed rows (worktree-cleanup US-004)', () => {
  const removed = (over: Partial<ThreadWorktreeRecord> = {}): ThreadWorktreeRecord => ({
    ...a, removedAt: '2026-10-17T00:00:00.000Z', removedReason: 'pr_done', ...over,
  });

  it('refuses 409 threads.noWorktree for a thread whose only worktree is removed', () => {
    expect(() => resolveThreadWorktree([removed()])).toThrow(ConflictAppException);
    expect(() => resolveThreadWorktree([removed()])).toThrow(expect.objectContaining({ prefix: 'threads.noWorktree', args: {} }));
  });

  it('refuses 409 threads.noWorktree with the repoId for a named removed worktree', () => {
    const live = { ...a, id: 'w2', repoId: 'r2' };
    const gone = removed({ id: 'w3', repoId: 'r3' });
    expect(() => resolveThreadWorktree([live, gone], 'r3')).toThrow(expect.objectContaining({
      prefix: 'threads.noWorktree', args: { repoId: 'r3' },
    }));
  });

  it('resolves the live row beside a removed one, named or sole live', () => {
    const live = { ...a, id: 'w2', repoId: 'r2' };
    const gone = removed({ id: 'w3', repoId: 'r3' });
    expect(resolveThreadWorktree([gone, live])).toBe(live);
    expect(resolveThreadWorktree([gone, live], 'r2')).toBe(live);
  });
});
