import { describe, expect, test } from '@jest/globals'
import { toCreateThreadBody } from '~/lib/thread-create'
import type { ThreadCreateValues } from '~/lib/thread-create'
import { flowStartState } from '~/lib/fleet-flow-start'
import { ticketWorkAction } from '~/lib/ticket-next-step'
import { buildThreadTimeline } from '~/lib/thread-timeline'
import { leavesChangesOnOldRunner } from '~/lib/thread-move'
import type { ChatMessageDto, ThreadDetailDto, ThreadWorktreeDto, ThreadWriteResult } from '~/lib/thread-types'

/**
 * thread-grow-in-place US-015: every remaining web read of thread-level checkout state moves to the worktree row.
 *
 * A thread's checkout state — the published spec, the files write_doc touched, the last Publish or Discard, the PR —
 * belongs to a worktree (US-002), so the flow-start gate, the ticket next step, the timeline and the move warning all
 * read `thread.worktrees` instead of the dropped thread columns. A PROJECT thread also carries a mode now, so its
 * create body sends the one the person chose.
 */

const worktree = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw1',
  threadId: 'th1',
  repoId: 'r1',
  repo: 'acme/app',
  feature: 'add-auth',
  baseRef: 'main',
  specPath: '.nax/features/add-auth/spec.md',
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

const thread = (over: Partial<ThreadDetailDto> = {}): ThreadDetailDto => ({
  id: 'th1',
  kind: 'REPO',
  mode: 'read',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'add-auth',
  title: 'Auth spec',
  createdById: 'u1',
  runnerId: 'r1',
  backend: { kind: 'native' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/add-auth/spec.md',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  worktrees: [worktree()],
  ...over,
})

const message = (id: string, createdAt: string): ChatMessageDto => ({
  id,
  seq: 1,
  jobId: null,
  turnId: null,
  role: 'user',
  authorUserId: 'u1',
  clientMessageId: null,
  content: id,
  toolSummary: null,
  status: 'complete',
  errorReason: null,
  usage: null,
  costUsd: null,
  costSource: null,
  createdAt,
})

const NO_JOBS = { plan: null, run: null }

describe('US-015 AC-3: a PROJECT create body carries the chosen mode', () => {
  const values = (over: Partial<ThreadCreateValues> = {}): ThreadCreateValues => ({
    kind: 'PROJECT',
    repoId: '',
    baseRef: '',
    feature: '',
    title: 'Project chat',
    maxCostUsd: '5',
    agent: 'native',
    mode: 'read',
    model: '',
    effort: '',
    ...over,
  })

  test("AC-3: toCreateThreadBody for PROJECT values with mode ask returns a body with mode: 'ask'", () => {
    const body = toCreateThreadBody(values({ mode: 'ask' }))

    expect(body.kind).toBe('PROJECT')
    expect(body).toEqual({
      kind: 'PROJECT',
      title: 'Project chat',
      maxCostUsd: 5,
      backend: { kind: 'native' },
      mode: 'ask',
    })
  })

  test('AC-3 (edge): a PROJECT body keeps its mode, while an unset mode falls back to read', () => {
    expect(toCreateThreadBody(values({ mode: 'full' }))).toMatchObject({ kind: 'PROJECT', mode: 'full' })
    expect(toCreateThreadBody(values({ mode: 'other' as ThreadCreateValues['mode'] }))).toMatchObject({ kind: 'PROJECT', mode: 'read' })
  })
})

describe('US-015 AC-5, AC-6: flowStartState reads the REPO thread’s worktree', () => {
  test('AC-5: flowStartState for an unarchived REPO thread whose worktrees[0] has specPublished true and publishedSha s1 answers enabled: true', () => {
    const repoThread = thread({ worktrees: [worktree({ specPublished: true, publishedSha: 's1' })] })

    expect(flowStartState(repoThread, { canCreate: true, liveFlow: false })).toEqual({ visible: true, enabled: true, reason: null })
  })

  test('AC-6: flowStartState for an unarchived REPO thread whose worktrees[0] has specPublished false answers reason notPublished', () => {
    const repoThread = (specPublished: boolean) =>
      thread({ feature: 'f-min', specPath: '.nax/features/f-min/spec.md', worktrees: [worktree({ specPublished, publishedSha: 's1' })] })

    expect(flowStartState(repoThread(false), { canCreate: true, liveFlow: false })).toEqual({ visible: true, enabled: false, reason: 'notPublished' })
    // The same thread with only the worktree's specPublished flipped is startable: the flag read is the worktree's.
    expect(flowStartState(repoThread(true), { canCreate: true, liveFlow: false })).toEqual({ visible: true, enabled: true, reason: null })
  })

  test('AC-6 (edge): a thread with no worktree at all has nothing published to start a flow from', () => {
    expect(flowStartState(thread({ worktrees: [] }), { canCreate: true, liveFlow: false })).toEqual({ visible: true, enabled: false, reason: 'notPublished' })
  })
})

describe('US-015 AC-7: the ticket next step reads the worktree’s published spec', () => {
  test('AC-7: the ticket next step for a thread whose worktrees[0].specPublished is true is the plan step', () => {
    const discussion = { id: 'th1', status: 'ACTIVE', worktrees: [worktree({ specPublished: true })] }

    expect(ticketWorkAction([], [], [discussion])).toEqual({ kind: 'plan', threadId: 'th1' })
  })

  test('AC-7 (edge): an unpublished worktree keeps the thread read-only', () => {
    const discussion = { id: 'th1', status: 'ACTIVE', worktrees: [worktree({ specPublished: false })] }

    expect(ticketWorkAction([], [], [discussion])).toEqual({ kind: 'openThread', threadId: 'th1' })
  })
})

describe('US-015 AC-8: the timeline shows one write entry per worktree', () => {
  const write = (jobId: string, at: string): ThreadWriteResult => ({
    kind: 'discarded', jobId, at, sha: 'abc1234',
  })

  test('AC-8: the timeline of a thread with two worktrees that each have a lastWrite contains two write entries', () => {
    const entries = buildThreadTimeline(
      [message('m1', '2026-10-14T10:00:00.000Z')],
      thread({
        worktrees: [
          worktree({ id: 'tw1', lastWrite: write('w1', '2026-10-14T10:02:00.000Z') }),
          worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', lastWrite: write('w2', '2026-10-14T10:04:00.000Z') }),
        ],
      }),
      NO_JOBS,
    )

    const writes = entries.filter(entry => entry.kind === 'write')
    expect(writes).toHaveLength(2)
    expect(writes.map(entry => entry.key)).toEqual(['write:r1:w1', 'write:r2:w2'])
    expect(entries.map(entry => entry.kind)).toEqual(['message', 'write', 'write'])
  })
})

describe('US-015 AC-9, AC-10: the move warning follows the worktree', () => {
  test('AC-9: leavesChangesOnOldRunner for a PROJECT thread in mode ask with one worktree answers true', () => {
    const projectThread = thread({
      kind: 'PROJECT',
      mode: 'ask',
      repoId: null,
      baseRef: null,
      feature: null,
      specPath: null,
      worktrees: [worktree({ threadId: 'th1', repoId: 'r7', repo: 'acme/app' })],
    })

    expect(leavesChangesOnOldRunner(projectThread)).toBe(true)
  })

  test('AC-10: leavesChangesOnOldRunner for a PROJECT thread in mode read with no worktree answers false', () => {
    const projectThread = (mode: ThreadDetailDto['mode'], worktrees: ThreadWorktreeDto[]): ThreadDetailDto =>
      thread({ kind: 'PROJECT', mode, repoId: null, baseRef: null, feature: null, specPath: null, worktrees })

    expect(leavesChangesOnOldRunner(projectThread('read', []))).toBe(false)
    // The same empty worktree list in `ask` mode is still safe: with no worktree there is nothing to leave behind.
    expect(leavesChangesOnOldRunner(projectThread('ask', []))).toBe(false)
    // One worktree and a write-capable mode is the case that does leave changes behind.
    expect(leavesChangesOnOldRunner(projectThread('ask', [worktree()]))).toBe(true)
  })

  test('AC-10 (edge): a PROJECT thread with no worktree yet has nothing to leave behind, and a WORKSPACE thread never does', () => {
    expect(leavesChangesOnOldRunner(thread({ kind: 'PROJECT', mode: 'full', worktrees: [] }))).toBe(false)
    expect(leavesChangesOnOldRunner(thread({ kind: 'WORKSPACE', mode: 'full' }))).toBe(false)
  })
})
