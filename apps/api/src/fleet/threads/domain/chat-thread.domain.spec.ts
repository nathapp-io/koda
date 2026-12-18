import { ValidationAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../../common/exceptions/conflict-app.exception';
import { resolveThreadWorktree } from './chat-thread.domain';
import type { ThreadWorktreeRecord } from './thread-worktree.domain';

const a: ThreadWorktreeRecord = {
  id: 'w1', threadId: 't1', repoId: 'r1', repo: 'acme/one', feature: 'f', baseRef: 'main',
  specPath: '.nax/features/f/spec.md', writtenPaths: [], publishedSha: null, specPublished: false,
  lastWrite: null, stale: false, prUrl: null, prNumber: null, prError: null,
  prRequestedById: null, prRequestedByType: null, prReviewJobId: null, prReviewError: null,
  latestSpecVersion: null, latestSpecSha256: null, publishedSpecSha256: null,
  createdAt: new Date(), updatedAt: new Date(),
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
