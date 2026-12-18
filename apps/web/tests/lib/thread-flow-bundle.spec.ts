import { describe, expect, test } from '@jest/globals'
import { bundleBarState, bundleBody, bundleTotal } from '~/lib/thread-flow-bundle'
import type { ThreadWorktreeDto } from '~/lib/thread-types'

const wt = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw', threadId: 'th', repoId: 'r', repo: 'owner/repo', feature: 'feat', baseRef: 'main', specPath: 'spec.md',
  writtenPaths: [], publishedSha: 'abc', specPublished: true, lastWrite: null, stale: false, prUrl: null, prNumber: null,
  prError: null, prReviewJobId: null, prReviewError: null, handoff: { plan: null, run: null },
  latestSpecSha256: 'hash', publishedSpecSha256: 'hash', ...over,
})

describe('thread flow bundle helpers', () => {
  test('AC-1: asks to publish when any worktree is unpublished or draft is ahead', () => {
    expect(bundleBarState([wt({ writtenPaths: ['spec.md'] })])).toBe('publish')
    expect(bundleBarState([wt({ publishedSha: null })])).toBe('publish')
    expect(bundleBarState([wt({ latestSpecSha256: 'new' })])).toBe('publish')
  })
  test('AC-2: starts when every worktree is published and no draft is ahead', () => {
    expect(bundleBarState([wt(), wt({ repoId: 'r2' })])).toBe('start')
  })
  test('AC-3: totals independent caps with two display decimals', () => {
    expect(bundleTotal([10, 4.125])).toBe('14.13')
  })
  test('AC-4: pins one repo per worktree in order and keeps its own cap', () => {
    const worktrees = [wt(), wt({ repoId: 'r2', publishedSha: 'def' })]
    expect(bundleBody(worktrees, { r: 2, r2: 4 }, { reviewer: 'rev', supervisor: 'sup' })).toEqual({
      repos: [{ repoId: 'r', specSha: 'abc', costCapUsd: 2 }, { repoId: 'r2', specSha: 'def', costCapUsd: 4 }],
      roles: { reviewer: 'rev', supervisor: 'sup' },
    })
  })
})
