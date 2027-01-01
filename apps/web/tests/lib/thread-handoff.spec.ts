import { describe, expect, test } from '@jest/globals'
import { handoffActionState, isHandoffBusy, showActionBar, showCreatorOnlyNotice, showStaleBanner } from '~/lib/thread-handoff'
import type { ChatMessageDto, ThreadDetailDto, ThreadHandoff, ThreadHandoffJob, ThreadWorktreeDto } from '~/lib/thread-types'

const message = (overrides: Record<string, unknown> = {}): ChatMessageDto => ({
  id: 'm1',
  seq: 1,
  jobId: 'j1',
  turnId: 't1',
  role: 'assistant',
  authorUserId: 'u1',
  clientMessageId: null,
  content: '',
  toolSummary: null,
  status: 'complete',
  errorReason: null,
  usage: null,
  costUsd: null,
  costSource: null,
  createdAt: '2026-10-14T00:00:00.000Z',
  ...overrides,
})

const job = (state: string, overrides: Partial<ThreadHandoffJob> = {}): ThreadHandoffJob => ({
  jobId: 'hj1',
  state,
  stateReason: null,
  ...overrides,
})

const thread = (overrides: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 't1',
  kind: 'REPO',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'f1',
  title: 'Plan the auth flow',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/f1/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  ...overrides,
})

/**
 * thread-grow-in-place US-014: everything a handoff action reads per checkout (written paths, the published spec, the
 * PLAN and RUN handoff, stale) lives on the worktree row, so the fixture carries it there and the thread fixture keeps
 * only what stays thread-level (mode, active job, session, messages).
 */
const worktree = (overrides: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw1',
  threadId: 't1',
  repoId: 'r1',
  repo: 'acme/app',
  feature: 'f1',
  baseRef: 'main',
  specPath: '.nax/features/f1/spec.md',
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
  ...overrides,
})

const handoffOf = (handoff: ThreadHandoff): Partial<ThreadWorktreeDto> => ({ handoff })

describe('US-001 thread handoff action rules', () => {
  test('US-001 AC1: isHandoffBusy returns true for a worktree whose handoff.run has state RUNNING', () => {
    const w = worktree(handoffOf({ plan: job('COMPLETED'), run: job('RUNNING') }))

    expect(isHandoffBusy(w)).toBe(true)
  })

  test('US-001 AC2: isHandoffBusy returns false for a worktree whose handoff.plan has state COMPLETED and whose handoff.run is null', () => {
    const w = worktree(handoffOf({ plan: job('COMPLETED'), run: null }))

    expect(isHandoffBusy(w)).toBe(false)
  })

  test('US-001 AC3: handoffActionState(thread, worktree, [], publish) returns nothingToPublish when the worktree has no written path', () => {
    const t = thread()

    expect(handoffActionState(t, worktree({ writtenPaths: [] }), [], 'publish')).toEqual({ enabled: false, reason: 'nothingToPublish' })
  })

  // Branch fix B1: `writtenPaths` counts write_doc only, and an ask/full turn edits the worktree through the agent's
  // own tools — so those modes publish the runner's own diff and the page must not block them on an empty list.
  test('B1: publish is enabled for an ask-mode thread with no written path', () => {
    const t = thread({ mode: 'ask' })

    expect(handoffActionState(t, worktree({ writtenPaths: [] }), [], 'publish')).toEqual({ enabled: true, reason: null })
  })

  test('B1: publish is enabled for a full-mode thread with no written path', () => {
    const t = thread({ mode: 'full' })

    expect(handoffActionState(t, worktree({ writtenPaths: [] }), [], 'publish')).toEqual({ enabled: true, reason: null })
  })

  test('B1: a read-mode thread without a written path is still blocked as nothing to publish', () => {
    const t = thread({ mode: 'read' })

    expect(handoffActionState(t, worktree({ writtenPaths: [] }), [], 'publish')).toEqual({ enabled: false, reason: 'nothingToPublish' })
  })

  test('B1: an ask-mode thread with no written path still refuses while a turn runs', () => {
    const t = thread({ mode: 'ask', activeJob: { id: 'j1', state: 'UPLOADING' } })

    expect(handoffActionState(t, worktree({ writtenPaths: [] }), [], 'publish')).toEqual({ enabled: false, reason: 'turnRunning' })
  })

  test('US-001 AC4: handoffActionState(thread, worktree, [], publish) returns handoffBusy when a path is written and handoff.plan is QUEUED', () => {
    const t = thread()
    const w = worktree({
      writtenPaths: ['.nax/features/f/spec.md'],
      handoff: { plan: job('QUEUED'), run: null },
    })

    expect(handoffActionState(t, w, [], 'publish')).toEqual({ enabled: false, reason: 'handoffBusy' })
  })

  test('US-001 AC5: handoffActionState(thread, worktree, messages, publish) returns turnRunning when a message is streaming', () => {
    const t = thread()
    const w = worktree({ writtenPaths: ['.nax/features/f/spec.md'] })
    const messages = [message({ id: 'm1', seq: 1, status: 'streaming' })]

    expect(handoffActionState(t, w, messages, 'publish')).toEqual({ enabled: false, reason: 'turnRunning' })
  })

  test('US-001 AC6: handoffActionState(thread, worktree, [], publish) returns turnRunning when the active job is UPLOADING', () => {
    const t = thread({ activeJob: { id: 'j1', state: 'UPLOADING' } })
    const w = worktree({ writtenPaths: ['.nax/features/f/spec.md'] })

    expect(handoffActionState(t, w, [], 'publish')).toEqual({ enabled: false, reason: 'turnRunning' })
  })

  test('US-001 AC7: handoffActionState(thread, worktree, [], publish) is enabled when the active job is RUNNING with no turn running', () => {
    const t = thread({ activeJob: { id: 'j1', state: 'RUNNING' } })
    const w = worktree({ writtenPaths: ['.nax/features/f/spec.md'] })

    expect(handoffActionState(t, w, [], 'publish')).toEqual({ enabled: true, reason: null })
  })

  test('US-001 AC8: handoffActionState(thread, worktree, [], plan) returns notPublished when the worktree has no published spec', () => {
    const t = thread({ activeJob: { id: 'j1', state: 'RUNNING' } })

    expect(handoffActionState(t, worktree({ specPublished: false }), [], 'plan')).toEqual({ enabled: false, reason: 'notPublished' })
  })

  test('US-001 AC9: handoffActionState(thread, worktree, [], plan) returns sessionActive when the spec is published, handoff is idle and activeJob is non-null', () => {
    const t = thread({ activeJob: { id: 'j1', state: 'RUNNING' } })
    const w = worktree({ specPublished: true, handoff: { plan: null, run: null } })

    expect(handoffActionState(t, w, [], 'plan')).toEqual({ enabled: false, reason: 'sessionActive' })
  })

  test('US-001 AC10: handoffActionState(thread, worktree, [], plan) is enabled when the spec is published, handoff is idle and activeJob is null', () => {
    const t = thread({ activeJob: null })
    const w = worktree({ specPublished: true, handoff: { plan: null, run: null } })

    expect(handoffActionState(t, w, [], 'plan')).toEqual({ enabled: true, reason: null })
  })

  test('US-001 AC11: handoffActionState(thread, worktree, [], run) returns notPlanned when handoff.plan is null', () => {
    const t = thread()

    expect(handoffActionState(t, worktree(handoffOf({ plan: null, run: null })), [], 'run')).toEqual({ enabled: false, reason: 'notPlanned' })
  })

  test('US-001 AC12: handoffActionState(thread, worktree, [], run) returns handoffBusy when handoff.plan is QUEUED', () => {
    const t = thread()

    expect(handoffActionState(t, worktree(handoffOf({ plan: job('QUEUED'), run: null })), [], 'run')).toEqual({ enabled: false, reason: 'handoffBusy' })
  })

  test('US-001 AC13: handoffActionState(thread, worktree, [], run) returns planNotCompleted when handoff.plan is FAILED and handoff.run is null', () => {
    const t = thread()

    expect(handoffActionState(t, worktree(handoffOf({ plan: job('FAILED'), run: null })), [], 'run')).toEqual({ enabled: false, reason: 'planNotCompleted' })
  })

  test('US-001 AC14: handoffActionState(thread, worktree, [], run) returns sessionActive when the plan is COMPLETED and activeJob is non-null', () => {
    const t = thread({ activeJob: { id: 'j1', state: 'RUNNING' } })
    const w = worktree(handoffOf({ plan: job('COMPLETED'), run: null }))

    expect(handoffActionState(t, w, [], 'run')).toEqual({ enabled: false, reason: 'sessionActive' })
  })

  test('US-001 AC15: handoffActionState(thread, worktree, [], discard) returns sessionActive when handoff is idle and activeJob is non-null', () => {
    const t = thread({ activeJob: { id: 'j1', state: 'RUNNING' } })

    expect(handoffActionState(t, worktree(handoffOf({ plan: null, run: null })), [], 'discard')).toEqual({ enabled: false, reason: 'sessionActive' })
  })
})

describe('US-014 handoff rules read the worktree row', () => {
  test('US-014 AC-9: handoffActionState(thread, worktree, messages, publish) reports nothingToPublish for a read-mode thread whose worktree has writtenPaths []', () => {
    const t = thread({ mode: 'read' })
    const w = worktree({ writtenPaths: [] })

    expect(handoffActionState(t, w, [], 'publish')).toEqual({ enabled: false, reason: 'nothingToPublish' })
  })

  test('plan is enabled for one worktree whose spec is published while another worktree of the thread has none', () => {
    const t = thread({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null, activeJob: null })
    const app = worktree({ repoId: 'r1', specPublished: true })
    const lib = worktree({ repoId: 'r2', repo: 'acme/lib', feature: 'g2', specPublished: false })

    expect(handoffActionState(t, app, [], 'plan')).toEqual({ enabled: true, reason: null })
    expect(handoffActionState(t, lib, [], 'plan')).toEqual({ enabled: false, reason: 'notPublished' })
  })

  test('run reads the worktree handoff, not the thread row handoff', () => {
    const t = thread({ handoff: { plan: job('COMPLETED'), run: null } })

    expect(handoffActionState(t, worktree(handoffOf({ plan: null, run: null })), [], 'run')).toEqual({ enabled: false, reason: 'notPlanned' })
  })

  test('US-014: showStaleBanner answers the worktree row stale flag', () => {
    expect(showStaleBanner(worktree({ stale: true }))).toBe(true)
    expect(showStaleBanner(worktree({ stale: false }))).toBe(false)
  })
})

describe('US-007 showActionBar scope rule', () => {
  // thread-grow-in-place US-014: a PROJECT thread with a worktree runs Publish, Discard, Plan and Run as a REPO thread
  // does; the strip renders no row for a thread without a worktree, so the bar is no longer limited by kind.
  test('US-014 AC-13: a PROJECT thread whose creator is the viewer offers the action bar', () => {
    const t = thread({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null })

    expect(showActionBar(t, true)).toBe(true)
  })

  test('US-007 AC-10: a thread whose viewer is not its creator shows no action bar', () => {
    const t = thread({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null })

    expect(showActionBar(t, false)).toBe(false)
  })

  test('AC11: an eligible REPO thread whose creator is the viewer shows the action bar', () => {
    const t = thread({ kind: 'REPO', archivedAt: null, sendRefusal: null })

    expect(showActionBar(t, true)).toBe(true)
  })
})

/**
 * web-ux-round4-leftovers US-005: a viewer who is not the creator is told why the Publish, Plan and Run controls are
 * missing — but only where the creator would see them. An archived thread, a removed worktree and a thread whose send
 * is disabled offer the creator nothing, so they show the notice to nobody.
 */
describe('US-005 showCreatorOnlyNotice', () => {
  test('US-005: answers true for an eligible thread, a live worktree and a viewer who is not the creator', () => {
    expect(showCreatorOnlyNotice(thread({ archivedAt: null, sendRefusal: null }), worktree(), false)).toBe(true)
  })

  test('US-005: answers false for the creator, who sees the bar itself', () => {
    expect(showCreatorOnlyNotice(thread({ archivedAt: null, sendRefusal: null }), worktree(), true)).toBe(false)
  })

  test('US-005 AC-8: answers false for an archived thread and a viewer who is not the creator', () => {
    expect(showCreatorOnlyNotice(thread({ archivedAt: '2026-10-14T00:00:00.000Z' }), worktree(), false)).toBe(false)
  })

  test('US-005 AC-9: answers false for a worktree with a removedAt and a viewer who is not the creator', () => {
    expect(showCreatorOnlyNotice(thread(), worktree({ removedAt: '2026-10-14T00:00:00.000Z' }), false)).toBe(false)
  })

  test('US-005 AC-10: answers false for a thread with the sendRefusal disabled and a viewer who is not the creator', () => {
    expect(showCreatorOnlyNotice(thread({ sendRefusal: 'disabled' }), worktree(), false)).toBe(false)
  })
})

/**
 * thread-steer US-007: queued input (`steering` / `waiting`) is a turn the thread has not finished with, so Publish
 * stays busy exactly as it does while a message streams. The worktree below is otherwise publish-eligible.
 */
describe('US-007 thread-steer: queued input keeps publish busy', () => {
  const publishable = () => worktree({
    writtenPaths: ['.nax/features/f/spec.md'],
  })
  const publishing = () => thread({
    mode: 'read',
    activeJob: { id: 'j1', state: 'RUNNING' },
  })

  test('US-007 AC-10: publish stays blocked while the only open message is steering', () => {
    const messages = [message({ id: 'm1', seq: 1, status: 'steering' })]

    expect(handoffActionState(publishing(), publishable(), messages, 'publish')).toEqual({ enabled: false, reason: 'turnRunning' })
  })

  test('US-007: publish stays blocked while the only open message is waiting', () => {
    const messages = [message({ id: 'm1', seq: 1, status: 'waiting' })]

    expect(handoffActionState(publishing(), publishable(), messages, 'publish')).toEqual({ enabled: false, reason: 'turnRunning' })
  })

  test('US-007: publish is enabled once every message of the transcript is settled', () => {
    const messages = [
      message({ id: 'm1', seq: 1, status: 'complete' }),
      message({ id: 'm2', seq: 2, status: 'steered' }),
      message({ id: 'm3', seq: 3, status: 'discarded' }),
    ]

    expect(handoffActionState(publishing(), publishable(), messages, 'publish')).toEqual({ enabled: true, reason: null })
  })
})

describe('mock-publish: publish in a read thread with no written path', () => {
  test.each([
    ['the mocks are ahead', { mocksAhead: true }],
    ['the runner could not fetch them', { mockSkipReason: 'fetch_failed' }],
    ['the runner cannot write them', { mockSkipReason: 'unsupported' }],
    ['the mocks folder was not a normal folder', { mockSkipReason: 'unsafe_path' }],
    ['the repository ignored them', { mockSkipReason: 'not_committed' }],
    ['the runner could not write them', { mockSkipReason: 'write_failed' }],
  ])('is offered when %s', (_name, over) => {
    expect(handoffActionState(thread(), worktree(over), [], 'publish')).toEqual({ enabled: true, reason: null })
  })

  test.each(['a_newer_reason'])('stays blocked after a %s skip', (mockSkipReason) => {
    expect(handoffActionState(thread(), worktree({ mockSkipReason }), [], 'publish')).toEqual({ enabled: false, reason: 'nothingToPublish' })
  })
})
