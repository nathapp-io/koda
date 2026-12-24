import { describe, expect, test } from '@jest/globals'
import { askTargets, draftAhead, draftWorktrees, openQuestions, panelWorktrees, specRefusalNotice } from '~/lib/thread-spec-panel'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * thread-spec-panel-flow US-009: the pure panel logic — which worktrees the panel offers, whether the draft is
 * ahead of the published spec, the spec's open questions and the lines a person can Ask about.
 */

const worktree = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw1',
  threadId: 'th1',
  repoId: 'r1',
  repo: 'acme/app',
  feature: 'f',
  baseRef: 'main',
  specPath: '.nax/features/f/spec.md',
  writtenPaths: [],
  publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null,
  specPublished: false,
  lastWrite: null,
  stale: false,
  prUrl: null,
  prNumber: null,
  prError: null,
  prReviewJobId: null,
  prReviewError: null,
  handoff: { plan: null, run: null },
  ...over,
})

const thread = (worktrees: ThreadWorktreeDto[] | undefined): Pick<ThreadDetailDto, 'worktrees'> =>
  worktrees === undefined ? {} : { worktrees }

/** One spec that exercises every ask target: headings, two AC lines, an open-questions section and a later section. */
const SPEC = [
  '# Draft spec',
  '',
  '## Goals',
  '',
  'The owner reads the draft.',
  '',
  '## Open Questions',
  '',
  '- Should the panel be read-only?',
  '- Is the amber block enough?',
  '',
  '## Acceptance Criteria',
  '',
  '### US-001',
  '',
  '1. [unit] the panel shows the latest version.',
  '2. [unit] the Ask button quotes the line.',
  '',
  '## Notes',
  '',
  '1. Not an acceptance criterion.',
].join('\n')

describe('US-006 specRefusalNotice', () => {
  const refused = (reason: 'too_large' | 'not_text' | 'unreadable' | 'hash_mismatch', bytes: number | null = null, removedAt: string | null = null): ThreadWorktreeDto =>
    worktree({ specRefusal: { reason, bytes, at: '2026-12-19T08:00:00.000Z' }, removedAt })

  test('AC-1: rounds the byte count up to KiB for a live too-large refusal', () => {
    expect(specRefusalNotice(refused('too_large', 300000))).toEqual({ key: 'fleet.threads.specRefusal.tooLarge', params: { size: 293 } })
    expect(specRefusalNotice(refused('too_large', 0))).toEqual({ key: 'fleet.threads.specRefusal.tooLarge', params: { size: 0 } })
  })

  test('AC-2: uses the size-less key when too-large bytes are null', () => {
    expect(specRefusalNotice(refused('too_large'))).toEqual({ key: 'fleet.threads.specRefusal.tooLargeNoSize' })
  })

  test('review W-L1: a too-large refusal whose bytes field is missing uses the size-less key, never NaN', () => {
    const partial = worktree({ specRefusal: { reason: 'too_large', at: '2026-12-19T08:00:00.000Z' } as unknown as ThreadWorktreeDto['specRefusal'] })
    expect(specRefusalNotice(partial)).toEqual({ key: 'fleet.threads.specRefusal.tooLargeNoSize' })
  })

  test('AC-3: maps every other refusal reason to its localized key', () => {
    expect(specRefusalNotice(refused('not_text'))).toEqual({ key: 'fleet.threads.specRefusal.notText' })
    expect(specRefusalNotice(refused('unreadable'))).toEqual({ key: 'fleet.threads.specRefusal.unreadable' })
    expect(specRefusalNotice(refused('hash_mismatch'))).toEqual({ key: 'fleet.threads.specRefusal.hashMismatch' })
  })

  test('AC-4: returns null when refusal is null or absent', () => {
    expect(specRefusalNotice(worktree({ specRefusal: null }))).toBeNull()
    expect(specRefusalNotice(worktree())).toBeNull()
  })

  test('AC-5: returns null for removed worktrees', () => {
    expect(specRefusalNotice(refused('unreadable', null, '2026-12-19T08:00:00.000Z'))).toBeNull()
  })
})

describe('US-009 panelWorktrees', () => {
  test('AC-1: answers only the worktrees with a stored draft, in the thread order', () => {
    const app = worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: 2 })
    const lib = worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', latestSpecVersion: 1 })
    const bare = worktree({ id: 'tw3', repoId: 'r3', repo: 'acme/bare', latestSpecVersion: null })

    // The thread order is what the API sent, not the order the drafts arrived in.
    expect(panelWorktrees(thread([app, bare, lib]))).toEqual([app, lib])
    expect(panelWorktrees(thread([bare]))).toEqual([])
    expect(panelWorktrees(thread([]))).toEqual([])
  })

  test('AC-14: answers [] for a thread whose worktrees are absent', () => {
    expect(panelWorktrees(thread(undefined))).toEqual([])
    expect(panelWorktrees({})).toEqual([])
    expect(panelWorktrees(null)).toEqual([])
  })

  test('#695: leaves out a worktree the cleanup pass removed, even with a stored draft', () => {
    const live = worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: 1, removedAt: null })
    const removed = worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', latestSpecVersion: 3, removedAt: '2026-12-19T03:11:24.290Z', removedReason: 'pr_done' })
    const legacy = worktree({ id: 'tw3', repoId: 'r3', repo: 'acme/old', latestSpecVersion: 1 })

    expect(panelWorktrees(thread([removed, live, legacy]))).toEqual([live, legacy])
    // Only removed worktrees hold a draft: the page has no spec to offer (`specAvailable` reads this list).
    expect(panelWorktrees(thread([removed]))).toEqual([])
  })

  test('#697: includes a live worktree whose first upload was refused and stores no draft', () => {
    const refusal = { reason: 'unreadable' as const, bytes: null, at: '2026-12-19T08:00:00.000Z' }
    const refused = worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: null, specRefusal: refusal })
    const draft = worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', latestSpecVersion: 1 })

    expect(panelWorktrees(thread([refused]))).toEqual([refused])
    expect(panelWorktrees(thread([draft, refused]))).toEqual([draft, refused])
  })

  test('#697: keeps refusal-only worktrees out of approval and removed rows out of both lists', () => {
    const refusal = { reason: 'too_large' as const, bytes: 300000, at: '2026-12-19T08:00:00.000Z' }
    const liveRefusal = worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: null, specRefusal: refusal })
    const removedRefusal = worktree({
      id: 'tw2', repoId: 'r2', repo: 'acme/lib', latestSpecVersion: null, specRefusal: refusal,
      removedAt: '2026-12-19T03:11:24.290Z', removedReason: 'pr_done',
    })
    const draft = worktree({ id: 'tw3', repoId: 'r3', repo: 'acme/web', latestSpecVersion: 2 })

    expect(panelWorktrees(thread([removedRefusal, liveRefusal, draft]))).toEqual([liveRefusal, draft])
    // A refusal-only worktree has no stored spec to publish or bundle.
    expect(draftWorktrees(thread([removedRefusal, liveRefusal, draft]))).toEqual([draft])
    expect(draftWorktrees(thread([liveRefusal]))).toEqual([])
    expect(draftWorktrees(thread(undefined))).toEqual([])
    expect(draftWorktrees(null)).toEqual([])
  })
})

describe('US-009 draftAhead', () => {
  test('AC-2: true when the latest draft differs from the published spec, false when they are equal', () => {
    expect(draftAhead(worktree({ latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'b'.repeat(64) }))).toBe(true)
    expect(draftAhead(worktree({ latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'a'.repeat(64) }))).toBe(false)
  })

  test('a draft is ahead while nothing has been published yet, and absent drafts are never ahead', () => {
    expect(draftAhead(worktree({ latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: null }))).toBe(true)
    expect(draftAhead(worktree({ latestSpecSha256: null, publishedSpecSha256: 'a'.repeat(64) }))).toBe(false)
    expect(draftAhead(worktree())).toBe(false)
  })
})

describe('US-009 openQuestions', () => {
  test('AC-3: answers the body of the open-questions section up to the next level-two heading', () => {
    expect(openQuestions(SPEC)).toBe('- Should the panel be read-only?\n- Is the amber block enough?')
  })

  test('AC-3: answers null when the spec has no open-questions section', () => {
    expect(openQuestions('## Goals\n\nThe owner reads the draft.')).toBeNull()
    expect(openQuestions('')).toBeNull()
  })

  test('the last section of the spec runs to the end, and an empty section answers an empty body', () => {
    expect(openQuestions('## Open Questions\n\nOnly question.')).toBe('Only question.')
    expect(openQuestions('## Open Questions\n\n## Goals\n\nx')).toBe('')
  })

  test('a heading inside a fenced code block neither starts nor ends the section', () => {
    const fenced = ['## Open Questions', '', '```md', '## Not a heading', 'still the body', '```', '', 'last line'].join('\n')

    expect(openQuestions(fenced)).toBe('```md\n## Not a heading\nstill the body\n```\n\nlast line')
  })
})

describe('US-009 askTargets', () => {
  test('AC-4: answers one target per heading and one per acceptance-criterion line, each with its quote', () => {
    expect(askTargets(SPEC)).toEqual([
      { kind: 'heading', text: '# Draft spec', quote: '> # Draft spec' },
      { kind: 'heading', text: '## Goals', quote: '> ## Goals' },
      { kind: 'heading', text: '## Open Questions', quote: '> ## Open Questions' },
      { kind: 'heading', text: '## Acceptance Criteria', quote: '> ## Acceptance Criteria' },
      { kind: 'heading', text: '### US-001', quote: '> ### US-001' },
      { kind: 'criterion', text: '1. [unit] the panel shows the latest version.', quote: '> 1. [unit] the panel shows the latest version.' },
      { kind: 'criterion', text: '2. [unit] the Ask button quotes the line.', quote: '> 2. [unit] the Ask button quotes the line.' },
      { kind: 'heading', text: '## Notes', quote: '> ## Notes' },
    ])
  })

  test('a numbered line outside the acceptance-criteria section is not a target', () => {
    const content = ['## Steps', '', '1. Run the tests.', '2. Read the output.'].join('\n')

    expect(askTargets(content)).toEqual([{ kind: 'heading', text: '## Steps', quote: '> ## Steps' }])
  })

  test('a bullet labelled AC-<n>, plain or bold, under Acceptance Criteria is a criterion target (#680)', () => {
    const content = [
      '## Acceptance Criteria',
      '- AC-1: `multiply(a, b)` returns `a * b`.',
      '  * **AC-2**: handles zero.',
      '+ AC-3 negative numbers work.',
      '- A plain bullet is not a criterion.',
      '- Mentions AC-4 mid-line only.',
      '1. A numbered item still is.',
      '## Notes',
      '- AC-9: outside the section.',
    ].join('\n')

    expect(askTargets(content)).toEqual([
      { kind: 'heading', text: '## Acceptance Criteria', quote: '> ## Acceptance Criteria' },
      { kind: 'criterion', text: '- AC-1: `multiply(a, b)` returns `a * b`.', quote: '> - AC-1: `multiply(a, b)` returns `a * b`.' },
      { kind: 'criterion', text: '* **AC-2**: handles zero.', quote: '> * **AC-2**: handles zero.' },
      { kind: 'criterion', text: '+ AC-3 negative numbers work.', quote: '> + AC-3 negative numbers work.' },
      { kind: 'criterion', text: '1. A numbered item still is.', quote: '> 1. A numbered item still is.' },
      { kind: 'heading', text: '## Notes', quote: '> ## Notes' },
    ])
  })

  test('a heading inside a fenced code block is not a target, and a spec with no heading answers none', () => {
    const fenced = ['## Goals', '', '```md', '## Inside the fence', '```'].join('\n')

    expect(askTargets(fenced).map(target => target.text)).toEqual(['## Goals'])
    expect(askTargets('just text\nwith two lines')).toEqual([])
  })
})
