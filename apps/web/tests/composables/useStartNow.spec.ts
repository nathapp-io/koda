import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { effectScope, ref } from 'vue'
import type { Ref } from 'vue'
import { ApiError } from '~/composables/useApi'
import { createThreadController, type ThreadActionResult, type ThreadApi } from '~/lib/thread-controller'
import type { ThreadDetailDto, ThreadSlotHolder } from '~/lib/thread-types'
import { i18nStub, toastRecorder } from '../helpers/fleet-harness'
import type { ToastRecorder } from '../helpers/fleet-harness'
import { useStartNow } from '~/composables/useStartNow'

/**
 * US-007 AC-6..AC-9: `useStartNow` — the confirm, recheck and stop flow the project thread page used to
 * keep inline, extracted so the workspace thread page can offer the same confirmed stop.
 *
 * The composable reads `useConfirm`, `useI18n` and `useAppToast` as Nuxt auto-imports, so the spec
 * installs them on globalThis the way `tests/composables/use-agent-recheck.spec.ts` does.
 */
const g = globalThis as Record<string, unknown>

const holder = (over: Partial<ThreadSlotHolder> = {}): ThreadSlotHolder => ({
  id: 't2', title: 'Holder thread', jobId: 'j2', turnId: 'turn1', createdById: 'u2', ...over,
})

/** A queued turn listing `holders` on one runner. */
const queuedTurn = (holders: ThreadSlotHolder[], jobId = 'q1'): ThreadDetailDto['queuedTurn'] => ({
  jobId, queuedAt: '2026-01-01T00:00:00.000Z', verdict: 'no_fit',
  reasons: [{ runnerName: 'r1', reason: 'thread_capacity', holders }],
})

const threadDto = (queued?: ThreadDetailDto['queuedTurn']): ThreadDetailDto => ({
  id: 'th1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'f', title: 'Queued thread', createdById: 'u1',
  runnerId: 'rn1', backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5',
  costUsd: '0', tokens: null, specPath: null, pendingQuestion: null, session: null, lastActivityAt: '',
  createdAt: '', activeJob: null, writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
  preApproval: null, sendRefusal: null, handoff: { plan: null, run: null },
  ...(queued === undefined ? {} : { queuedTurn: queued }),
})

interface Harness {
  controller: { thread: Ref<ThreadDetailDto | null>; reloadThread: jest.Mock; stopHolder: jest.Mock }
  confirm: jest.Mock
  stopHolder: jest.Mock
  reloadThread: jest.Mock
  toasts: ToastRecorder
}

/** The flow's deps, with the confirm answer and the thread each reload will answer. */
function harness(options: {
  confirmAnswer?: boolean
  afterReload?: () => ThreadDetailDto
  stopResult?: ThreadActionResult
} = {}): Harness {
  const thread = ref<ThreadDetailDto | null>(threadDto(queuedTurn([holder()])))
  const reloadThread = jest.fn(async (): Promise<void> => {
    if (options.afterReload !== undefined) thread.value = options.afterReload()
  })
  const stopHolder = jest.fn(async (): Promise<ThreadActionResult> => options.stopResult ?? { ok: true })
  const confirm = jest.fn(async () => options.confirmAnswer ?? true)
  const toasts = toastRecorder()
  g.useConfirm = () => ({ confirm })
  g.useI18n = () => i18nStub()
  g.useAppToast = () => toasts
  return { controller: { thread, reloadThread, stopHolder }, confirm, reloadThread, stopHolder, toasts }
}

afterEach(() => {
  delete g.useConfirm
  delete g.useI18n
  delete g.useAppToast
})

describe('US-007 AC-6: the confirmed stop', () => {
  test('AC-6: startNow(holder) confirms, rechecks the reloaded queue and calls stopHolder with the holder job and turn', async () => {
    const h = harness({ afterReload: () => threadDto(queuedTurn([holder()])) })
    const { startNow } = useStartNow(h.controller, () => true)

    await startNow(holder())

    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(h.stopHolder).toHaveBeenCalledWith('t2', 'j2', 'turn1')
    // The flow still ends by reloading the thread and reporting the request.
    expect(h.reloadThread).toHaveBeenCalledTimes(2)
    expect(h.toasts.successes).toEqual(['fleet.threads.queued.stopRequested'])
  })
})

describe('US-007 AC-7..AC-9: the flow refuses before it stops', () => {
  test('AC-7: a confirm dialog that resolves false stops nothing and reads nothing', async () => {
    const h = harness({ confirmAnswer: false })
    const { startNow } = useStartNow(h.controller, () => true)

    await startNow(holder())

    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(h.stopHolder).not.toHaveBeenCalled()
    expect(h.reloadThread).not.toHaveBeenCalled()
  })

  test('AC-8: the reloaded queue no longer listing that holder stops nothing', async () => {
    // The holder's turn ended while the dialog was open: its job is gone from the queue.
    const h = harness({ afterReload: () => threadDto(queuedTurn([holder({ turnId: 'turn2' })])) })
    const { startNow } = useStartNow(h.controller, () => true)

    await startNow(holder())

    expect(h.reloadThread).toHaveBeenCalledTimes(1)
    expect(h.stopHolder).not.toHaveBeenCalled()
  })

  test('AC-9: a holder canStop refuses stops nothing', async () => {
    const h = harness()
    const { startNow } = useStartNow(h.controller, () => false)

    await startNow(holder())

    // Refused before the dialog: nothing to confirm and nothing to read.
    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.stopHolder).not.toHaveBeenCalled()
    expect(h.reloadThread).not.toHaveBeenCalled()
  })
})

describe('US-007: the preserved flow around the confirmed stop', () => {
  test('holds freeingSlot while the dialog is open and a second click stops nothing twice', async () => {
    let settle: ((ok: boolean) => void) | undefined
    const h = harness()
    h.confirm.mockImplementation(() => new Promise<boolean>((resolve) => { settle = resolve }))
    const { startNow, freeingSlot } = useStartNow(h.controller, () => true)

    const first = startNow(holder())
    expect(freeingSlot.value).toBe(true)

    // The button is disabled while busy; a click that got through anyway is dropped.
    await startNow(holder())
    expect(h.confirm).toHaveBeenCalledTimes(1)

    settle?.(true)
    await first

    expect(freeingSlot.value).toBe(false)
    expect(h.stopHolder).toHaveBeenCalledTimes(1)
  })

  test('a holder without a turnId asks nothing', async () => {
    const h = harness()
    const noTurn = holder()
    delete noTurn.turnId
    const { startNow } = useStartNow(h.controller, () => true)

    await startNow(noTurn)

    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.stopHolder).not.toHaveBeenCalled()
  })

  test('a held stop is reported as the approval request it awaits', async () => {
    const h = harness({ afterReload: () => threadDto(queuedTurn([holder()])), stopResult: { ok: false, pendingApproval: 'a1' } })
    const { startNow } = useStartNow(h.controller, () => true)

    await startNow(holder())

    expect(h.toasts.successes).toEqual(['fleet.threads.queued.stopPending'])
    expect(h.toasts.errors).toEqual([])
  })

  test('a refused stop toasts extractApiError and still reloads the thread', async () => {
    const h = harness({ afterReload: () => threadDto(queuedTurn([holder()])), stopResult: { ok: false, error: new ApiError(403, 'permissions') } })
    const { startNow } = useStartNow(h.controller, () => true)

    await startNow(holder())

    expect(h.toasts.errors).toEqual(['permissions'])
    expect(h.reloadThread).toHaveBeenCalledTimes(2)
  })

  test('branch fix B6: a page disposed while the queue recheck is pending posts no holder stop', async () => {
    const h = harness()
    let settleReload: (() => void) | undefined
    // The controller was stopped before the recheck answered, so `reloadThread` commits nothing and the stale
    // queue — which still lists the holder — is what the composable would read.
    h.reloadThread.mockImplementationOnce(() => new Promise<void>((resolve) => { settleReload = resolve }))
    const scope = effectScope()
    const composable = scope.run(() => useStartNow(h.controller, () => true))

    const pending = composable?.startNow(holder())
    await new Promise((resolve) => { setImmediate(resolve) })
    expect(h.reloadThread).toHaveBeenCalledTimes(1)
    scope.stop()                       // the page unmounts while the recheck is in flight
    settleReload?.()
    await pending

    expect(h.stopHolder).not.toHaveBeenCalled()
    expect(h.controller.thread.value?.queuedTurn?.jobId).toBe('q1')
  })

  test('a controller stopped during the queue recheck fails closed even without scope disposal', async () => {
    harness() // installs the dialog and toast dependencies
    let resolveRead!: (detail: ThreadDetailDto) => void
    const pendingRead = new Promise<ThreadDetailDto>((resolve) => { resolveRead = resolve })
    const get = jest.fn<ThreadApi['get']>().mockImplementation(() => pendingRead as never)
    const post = jest.fn<ThreadApi['post']>()
    const ctl = createThreadController({
      threadId: 'th1', threadPath: '/threads/th1',
      api: { get, post, patch: jest.fn<ThreadApi['patch']>() },
      openStream: () => ({ close: () => undefined }),
      setTimer: () => 0, clearTimer: () => undefined, now: () => 0,
    })
    ctl.thread.value = threadDto(queuedTurn([holder()]))
    const { startNow } = useStartNow(ctl, () => true)
    const pending = startNow(holder())
    await new Promise((resolve) => { setImmediate(resolve) })
    expect(get).toHaveBeenCalledTimes(1)
    ctl.stop()
    resolveRead(threadDto()) // queued turn has already started, but this snapshot is discarded
    await pending
    expect(ctl.thread.value?.queuedTurn?.jobId).toBe('q1')
    expect(get).toHaveBeenCalledTimes(1) // no holder recheck against the stale queue
    expect(post).not.toHaveBeenCalled()
  })

  test('a read that throws toasts extractApiError and clears freeingSlot', async () => {
    const h = harness({ afterReload: () => threadDto(queuedTurn([holder()])) })
    h.reloadThread.mockImplementation(async () => { throw new ApiError(503, 'threads.unavailable') })
    const { startNow, freeingSlot } = useStartNow(h.controller, () => true)

    await startNow(holder())

    expect(h.toasts.errors).toEqual(['threads.unavailable'])
    expect(h.stopHolder).not.toHaveBeenCalled()
    expect(freeingSlot.value).toBe(false)
  })
})
