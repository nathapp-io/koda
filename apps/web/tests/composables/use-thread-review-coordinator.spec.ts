import { describe, expect, jest, test } from '@jest/globals'
import { mountSetup } from '../helpers/mount-sfc'
import { useThreadReviewCoordinator } from '~/composables/useThreadReviewCoordinator'
import { reviewRows, reviewSnapshotEntry } from '~/lib/thread-review'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type { PendingActionDto, ThreadPendingApprovalDto } from '~/lib/thread-types'

/**
 * Whole-branch review B13: the page-owned batch coordinator validates every frozen request against the live
 * thread, active job, permissions and delivery state before sending the next decision, and stops when its owning
 * scope is disposed.
 */

const approval = (over: Partial<ThreadPendingApprovalDto> = {}): ThreadPendingApprovalDto => ({
  requestId: 'r1',
  tool: 'shell',
  summary: 'Run tests',
  expiresAt: '2099-01-01T00:00:00Z',
  ...over,
})

interface LiveThread {
  jobKey: string
  actions: PendingActionDto[]
  approvals: ThreadPendingApprovalDto[]
  isCreator: boolean
  canAnswer: boolean
}

function setup(decide: (id: string) => Promise<ThreadActionResult>, over: Partial<LiveThread> = {}) {
  const live: LiveThread = {
    jobKey: 'j1',
    actions: [],
    approvals: [approval(), approval({ requestId: 'r2', summary: 'Run build' })],
    isCreator: true,
    canAnswer: true,
    ...over,
  }
  const decideApproval = jest.fn((id: string) => decide(id))
  const decideAction = jest.fn(async () => undefined)
  let coordinator: ReturnType<typeof useThreadReviewCoordinator> | undefined
  const mounted = mountSetup(() => {
    coordinator = useThreadReviewCoordinator({
      activeJobKey: () => live.jobKey,
      actions: () => live.actions,
      approvals: () => live.approvals,
      isCreator: () => live.isCreator,
      canAnswer: () => live.canAnswer,
      decideApproval,
      decideAction,
    })
  })
  if (coordinator === undefined) throw new Error('coordinator was not created')
  const frozen = () => {
    const rows = reviewRows(live.actions, live.approvals, { isCreator: live.isCreator, canAnswer: live.canAnswer })
    return rows.map(reviewSnapshotEntry)
  }
  return { live, coordinator, decideApproval, decideAction, frozen, unmount: mounted.unmount }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const tick = async (): Promise<void> => { await new Promise((resolve) => { setImmediate(resolve) }) }

describe('useThreadReviewCoordinator — batch validation', () => {
  test('stops when the next request is replaced while the first decision is in flight', async () => {
    const first = deferred<ThreadActionResult>()
    const m = setup((id) => id === 'r1' ? first.promise : Promise.resolve({ ok: true }))
    try {
      const running = m.coordinator.runBatch('j1', m.frozen())
      await tick()
      expect(m.decideApproval.mock.calls).toEqual([['r1', 'allow']])

      m.live.approvals = [approval(), approval({ requestId: 'r2', summary: 'Run build now' })]
      first.resolve({ ok: true })
      await running

      expect(m.decideApproval.mock.calls).toEqual([['r1', 'allow']])
    } finally { m.unmount() }
  })

  test('stops when a later request is removed while the first decision is in flight', async () => {
    const first = deferred<ThreadActionResult>()
    const m = setup((id) => id === 'r1' ? first.promise : Promise.resolve({ ok: true }))
    try {
      const running = m.coordinator.runBatch('j1', m.frozen())
      await tick()
      m.live.approvals = [approval()]
      first.resolve({ ok: true })
      await running
      expect(m.decideApproval.mock.calls).toEqual([['r1', 'allow']])
    } finally { m.unmount() }
  })

  test('stops when the permission is revoked while the first decision is in flight', async () => {
    const first = deferred<ThreadActionResult>()
    const m = setup((id) => id === 'r1' ? first.promise : Promise.resolve({ ok: true }))
    try {
      const running = m.coordinator.runBatch('j1', m.frozen())
      await tick()
      m.live.canAnswer = false
      first.resolve({ ok: true })
      await running
      expect(m.decideApproval.mock.calls).toEqual([['r1', 'allow']])
    } finally { m.unmount() }
  })

  test('stops when a later request gains a delivery while the first decision is in flight', async () => {
    const first = deferred<ThreadActionResult>()
    const m = setup((id) => id === 'r1' ? first.promise : Promise.resolve({ ok: true }))
    try {
      const running = m.coordinator.runBatch('j1', m.frozen())
      await tick()
      m.live.approvals = [
        approval(),
        approval({ requestId: 'r2', summary: 'Run build', delivery: { decision: 'allow', result: 'ok', detail: null, at: '2026-10-14T10:00:00.000Z' } }),
      ]
      first.resolve({ ok: true })
      await running
      expect(m.decideApproval.mock.calls).toEqual([['r1', 'allow']])
    } finally { m.unmount() }
  })

  test('stops when the active job changes while the first decision is in flight', async () => {
    const first = deferred<ThreadActionResult>()
    const m = setup((id) => id === 'r1' ? first.promise : Promise.resolve({ ok: true }))
    try {
      const running = m.coordinator.runBatch('j1', m.frozen())
      await tick()
      m.live.jobKey = 'j2'
      first.resolve({ ok: true })
      await running
      expect(m.decideApproval.mock.calls).toEqual([['r1', 'allow']])
    } finally { m.unmount() }
  })

  test('cancels the rest of the batch when its owning scope is disposed', async () => {
    const first = deferred<ThreadActionResult>()
    const m = setup((id) => id === 'r1' ? first.promise : Promise.resolve({ ok: true }))
    const running = m.coordinator.runBatch('j1', m.frozen())
    await tick()
    m.unmount()
    first.resolve({ ok: true })
    await running
    expect(m.decideApproval.mock.calls).toEqual([['r1', 'allow']])
  })

  test('sends each frozen request once and keeps its queued state shared', async () => {
    const m = setup(async () => ({ ok: true }))
    try {
      await m.coordinator.runBatch('j1', m.frozen())
      expect(m.decideApproval.mock.calls).toEqual([['r1', 'allow'], ['r2', 'allow']])
      expect(m.coordinator.readRequest('runner:r1').sent).toBe(true)
      expect(m.coordinator.readJob('j1').sending).toBe(false)
    } finally { m.unmount() }
  })
})
