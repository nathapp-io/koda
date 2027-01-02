import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'
import { bundleBarState, bundleBody, bundleTotal, publishJobActive, publishOutcomeCheck, publishOutcomeKey } from '~/lib/thread-flow-bundle'
import { mockSkipMessageKey, mockSkipOffersRetry, RETRYABLE_MOCK_SKIPS } from '~/lib/mock-skip'
import type { ThreadWorktreeDto, ThreadWriteResult } from '~/lib/thread-types'

const wt = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw', threadId: 'th', repoId: 'r', repo: 'owner/repo', feature: 'feat', baseRef: 'main', specPath: 'spec.md',
  writtenPaths: [], publishedSha: 'abc', mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null, specPublished: true, lastWrite: null, stale: false, prUrl: null, prNumber: null,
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

const published = (jobId: string, at = '2026-12-18T10:00:00.000Z'): ThreadWriteResult => ({
  kind: 'published', jobId, at, sha: 'sha', paths: [], ignored: [],
})

describe('publish outcome identity (branch fix B4)', () => {
  test('the identity is the newest write, so a moved writtenPaths or publishedSha is not an outcome', () => {
    const before = publishOutcomeKey(wt({ lastWrite: published('job-1') }))
    expect(publishOutcomeKey(wt({ lastWrite: published('job-1'), writtenPaths: [], publishedSha: 'other' }))).toBe(before)
    expect(publishOutcomeKey(wt({ lastWrite: published('job-1', '2026-12-18T10:00:01.000Z') }))).not.toBe(before)
    expect(publishOutcomeKey(wt({ lastWrite: published('job-2') }))).not.toBe(before)
    expect(publishOutcomeKey(wt({ lastWrite: null }))).toBe('none')
  })

  test('only a new published write from the dispatched job confirms the publish', () => {
    const dispatch = { before: publishOutcomeKey(wt({ lastWrite: published('job-old') })), jobId: 'job-1' }
    // The write the bar saw before dispatching is not an outcome yet, even if writtenPaths moved with it.
    expect(publishOutcomeCheck(wt({ lastWrite: published('job-old'), writtenPaths: ['spec.md'] }), dispatch)).toBe('wait')
    // Another job's write is not this dispatch's outcome.
    expect(publishOutcomeCheck(wt({ lastWrite: published('job-other', '2026-12-18T10:00:02.000Z') }), dispatch)).toBe('wait')
    expect(publishOutcomeCheck(wt({ lastWrite: published('job-1') }), dispatch)).toBe('done')
    expect(publishOutcomeCheck(wt({ lastWrite: { kind: 'publish_failed', jobId: 'job-1', at: '2026-12-18T10:00:00.000Z', reason: 'git_error' } }), dispatch)).toBe('failed')
  })

  test('a publish steered into a live session is confirmed by any new published write', () => {
    const dispatch = { before: publishOutcomeKey(wt({ lastWrite: published('job-old') })), jobId: null }
    expect(publishOutcomeCheck(wt({ lastWrite: published('job-old') }), dispatch)).toBe('wait')
    expect(publishOutcomeCheck(wt({ lastWrite: published('job-session', '2026-12-18T10:00:05.000Z') }), dispatch)).toBe('done')
    // No standalone job to wait out: the live session's own active job is not one this bar dispatched.
    expect(publishJobActive({ activeJob: { id: 'job-session' } }, dispatch)).toBe(false)
  })

  test('the dispatched standalone job still active keeps the next repository waiting', () => {
    const dispatch = { before: 'none', jobId: 'job-1' }
    expect(publishJobActive({ activeJob: { id: 'job-1' } }, dispatch)).toBe(true)
    expect(publishJobActive({ activeJob: { id: 'job-2' } }, dispatch)).toBe(false)
    expect(publishJobActive({ activeJob: null }, dispatch)).toBe(false)
  })
})

const RETRY_REASONS = ['unsupported', 'fetch_failed', 'checksum_mismatch', 'unsafe_path', 'not_committed', 'too_many_paths', 'write_failed']

describe('mock-publish: the bar step and the mock skip rules', () => {
  const written = [false, true]
  const specAhead = [false, true]
  const mocksAhead = [false, true]
  const skips: Array<string | null> = [null, 'fetch_failed', 'not_committed']
  const combinations = written.flatMap(w => specAhead.flatMap(s => mocksAhead.flatMap(m => skips.map(skip => [w, s, m, skip] as const))))

  test.each(combinations)('written=%s specAhead=%s mocksAhead=%s skip=%s', (w, s, m, skip) => {
    const expected = w || s || m ? 'publish' : 'start'
    expect(bundleBarState([wt({
      writtenPaths: w ? ['spec.md'] : [], latestSpecSha256: s ? 'new' : 'hash', mocksAhead: m, mockSkipReason: skip,
    })])).toBe(expected)
  })

  test.each(RETRY_REASONS)('%s offers another publish without holding back the start step', (reason) => {
    expect(mockSkipOffersRetry(reason)).toBe(true)
    expect(bundleBarState([wt({ mockSkipReason: reason })])).toBe('start')
  })

  test('the retryable reasons are the ones the API lets through again', () => {
    // Read as text: the apps may not import each other.
    const source = readFileSync(join(__dirname, '..', '..', '..', 'api', 'src', 'fleet', 'mocks', 'mock-skip.ts'), 'utf8')
    const declared = /RETRYABLE_MOCK_SKIP_REASONS = \[([^\]]*)\]/.exec(source)?.[1] ?? ''
    const api = [...declared.matchAll(/'([^']*)'/g)].map(match => match[1])
    expect(api.sort()).toEqual([...RETRYABLE_MOCK_SKIPS].sort())
  })

  test.each([null, 'a_newer_reason'])('%s offers no retry', (reason) => {
    expect(mockSkipOffersRetry(reason)).toBe(false)
  })

  test.each(RETRY_REASONS)('%s has its own message key', (reason) => {
    expect(mockSkipMessageKey(reason)).toBe(`fleet.threads.bar.mockSkip.${reason}`)
  })

  test.each(['a_newer_reason', 'toString', ''])('an unknown reason %j uses the generic key', (reason) => {
    expect(mockSkipMessageKey(reason)).toBe('fleet.threads.bar.mockSkip.other')
  })
})

describe('mock-flow-checks: the acknowledgement in the bundle body', () => {
  const roles = { reviewer: 'rev', supervisor: 'sup' }
  test.each(['changes', 'undeclared'])('a %s gap in any worktree sends ackNoMock', (uiMockGap) => {
    expect(bundleBody([wt(), wt({ repoId: 'r2', uiMockGap })], {}, roles)).toHaveProperty('ackNoMock', true)
  })
  test.each([null, 'a_newer_gap'])('gap %s sends no ackNoMock key', (uiMockGap) => {
    expect(bundleBody([wt({ uiMockGap })], {}, roles)).not.toHaveProperty('ackNoMock')
  })

  test('#849: each pin carries its own tickets, an empty list included', () => {
    const body = bundleBody([wt(), wt({ repoId: 'r2' })], {}, { reviewer: 'r', supervisor: 's' }, { r: ['KEY-1'], r2: [] })
    expect(body.repos.map(({ tickets }) => tickets)).toEqual([['KEY-1'], []])
  })
})
