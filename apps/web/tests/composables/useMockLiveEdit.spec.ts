import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick, ref, shallowRef } from 'vue'
import { loadSourceModule, mountSetup, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { comment } from '../helpers/mock-comment-fixtures'
import { mockDto } from '../helpers/mock-fixtures'
import type { SendOutcome } from '~/composables/useMockComments'
import type { MockLiveEdit, MockLiveEditDeps } from '~/composables/useMockLiveEdit'
import type { MockCommentDto } from '~/lib/mock-comment-types'
import type { MockDto } from '~/lib/mock-types'

const KEY = 'koda.mock.live.mk1'
const g = globalThis as Record<string, unknown>
const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}

let app: { unmount: () => void } | null = null
afterEach(() => { app?.unmount(); app = null; delete g.localStorage })

function storage(initial: Record<string, string> = {}) {
  let items = { ...initial }
  const fake = {
    getItem: (key: string) => items[key] ?? null,
    setItem: (key: string, value: string) => { items = { ...items, [key]: value } },
    removeItem: (key: string) => { const { [key]: _gone, ...rest } = items; items = rest },
  }
  g.localStorage = fake
  return fake
}

async function setup(options: { stored?: Record<string, string>; mock?: Partial<MockDto> } = {}) {
  const local = storage(options.stored)
  const mock = shallowRef<MockDto | null>(null)
  const comments = shallowRef<MockCommentDto[]>([])
  const send = jest.fn(async (_options?: unknown): Promise<SendOutcome> => ({ kind: 'sent', n: 1, changed: 0 }))
  const readCost = jest.fn(async () => undefined)
  const refresh = jest.fn(async () => undefined)
  const userId = ref<string | null>('u1')
  const canComment = ref(true)
  const canSend = ref(true)
  const mod = loadSourceModule(webFile('composables', 'useMockLiveEdit.ts'), { useI18n: enI18n })
  const use = mod.useMockLiveEdit as (id: string, deps: MockLiveEditDeps) => MockLiveEdit
  let live!: MockLiveEdit
  app = mountSetup(() => {
    live = use('mk1', { store: { send, comments }, mock, userId, canComment, canSend, readCost, refresh })
  })
  const reread = async (over: Partial<MockDto> = {}): Promise<void> => {
    mock.value = mockDto({ status: 'ACTIVE', threadTurnOpen: false, ...options.mock, ...over })
    await flush()
  }
  await reread()
  return { live, local, mock, comments, send, readCost, refresh, userId, canComment, canSend, reread }
}

describe('useMockLiveEdit', () => {
  test('is off by default, and remembers who turned it on', async () => {
    const { live, local, readCost } = await setup()
    expect(live.available.value).toBe(true)
    expect(live.on.value).toBe(false)
    live.toggle(true)
    expect(live.on.value).toBe(true)
    expect(local.getItem(KEY)).toBe('u1')
    expect(readCost).toHaveBeenCalledTimes(1)
    live.toggle(false)
    expect(local.getItem(KEY)).toBeNull()
  })

  test('comes back on for the person who turned it on', async () => {
    const { live, send } = await setup({ stored: { [KEY]: 'u1' } })
    expect(live.on.value).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })

  test("reads another person's choice as off", async () => {
    const { live } = await setup({ stored: { [KEY]: 'u2' } })
    expect(live.on.value).toBe(false)
  })

  test('works without any storage', async () => {
    const { live } = await setup()
    g.localStorage = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') }, removeItem: () => { throw new Error('blocked') } }
    live.toggle(true)
    expect(live.on.value).toBe(true)
  })

  test("a save by the viewer sends the viewer's own comments", async () => {
    const { live, send } = await setup()
    live.saved()
    expect(send).not.toHaveBeenCalled()
    live.toggle(true)
    live.saved()
    await flush()
    expect(send).toHaveBeenCalledWith({ mine: true })
    expect(send).toHaveBeenCalledTimes(1)
  })

  test("a re-read with another person's unsent comment sends nothing", async () => {
    const { live, send, comments, reread } = await setup()
    live.toggle(true)
    comments.value = [comment('c1', { author: { type: 'USER', id: 'u2', name: 'KL' } })]
    await reread()
    await reread()
    expect(send).not.toHaveBeenCalled()
  })

  test('holds during an open turn and sends once when it ends', async () => {
    const { live, send, reread } = await setup()
    live.toggle(true)
    await reread({ threadTurnOpen: true })
    live.saved()
    live.saved()
    expect(live.status.value).toBe('holding')
    await reread({ threadTurnOpen: false })
    await reread({ threadTurnOpen: false })
    expect(send).toHaveBeenCalledTimes(1)
  })

  test('does not offer the switch on a mock from an older API, without the open turn field', async () => {
    const { live, send } = await setup({ mock: { threadTurnOpen: undefined }, stored: { [KEY]: 'u1' } })
    expect(live.available.value).toBe(false)
    live.toggle(true)
    live.saved()
    await flush()
    expect(live.on.value).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  test('shows a refusal with the server message and tries again on the next change', async () => {
    const { live, send, reread } = await setup()
    send.mockResolvedValueOnce({ kind: 'refused', error: 'The input queue of this thread is full' })
    live.toggle(true)
    live.saved()
    await flush()
    expect(live.status.value).toBe('refused')
    expect(live.refusal.value).toBe('The input queue of this thread is full')
    await reread()
    expect(send).toHaveBeenCalledTimes(2)
    expect(live.status.value).toBe('idle')
  })

  test('does not retry an undelivered message on later thread changes', async () => {
    const { live, send, reread } = await setup()
    send.mockResolvedValueOnce({ kind: 'undelivered' })
    live.toggle(true)
    live.saved()
    await flush()
    await reread()
    await reread()
    await reread()
    expect(live.status.value).toBe('undelivered')
    expect(live.refusal.value).toBe('Nothing was sent: the message did not reach the agent. Try again.')
    expect(send).toHaveBeenCalledTimes(1)
  })

  test('sends a comment edited while its send was in flight once the turn ends', async () => {
    const { live, send, comments, reread } = await setup()
    let answer: (outcome: SendOutcome) => void = () => undefined
    send.mockImplementationOnce(() => new Promise<SendOutcome>((resolve) => { answer = resolve }))
    live.toggle(true)
    comments.value = [comment('c1', { body: 'make it blue' })]
    live.saved('c1')
    comments.value = [comment('c1', { body: 'make it green' })]
    await flush()
    live.saved('c1')
    // The message was delivered with the old text, so the comment is still unsent.
    answer({ kind: 'sent', n: 0, changed: 1 })
    await flush()
    await reread({ threadTurnOpen: true })
    expect(live.status.value).toBe('holding')
    expect(live.refusal.value).toBeNull()
    expect(send).toHaveBeenCalledTimes(1)
    await reread({ threadTurnOpen: false })
    await reread({ threadTurnOpen: false })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith({ mine: true })
  })

  const pendingOne = comment('c1', { pendingSend: true })
  const gone = { ...pendingOne, pendingSend: false, sentAt: '2026-12-24T00:00:00.000Z' }

  /** A live send answered "held" over `covered`, as the list shows them after the send's own reload. */
  async function held(covered: MockCommentDto[] = [pendingOne]) {
    const state = await setup()
    state.send.mockImplementationOnce(async () => {
      state.comments.value = covered
      return { kind: 'held', requestId: 'req1' }
    })
    state.live.toggle(true)
    state.live.saved()
    await flush()
    return state
  }

  test.each([
    ['edited', [{ ...pendingOne, pendingSend: false, body: 'better' }]],
    ['replied to', [{ ...pendingOne, replies: [comment('r1', { parentId: 'c1' })] }]],
  ])('keeps waiting when a covered comment is %s while the request is held', async (_name, after) => {
    const { live, send, comments, reread } = await held()
    comments.value = after
    await flush()
    live.saved()
    await reread()
    await reread()
    expect(live.status.value).toBe('waitingApproval')
    expect(send).toHaveBeenCalledTimes(1)
  })

  test("waits for a held send that covers only another person's comment the viewer reopened", async () => {
    const theirs = comment('c1', { author: { type: 'USER', id: 'u2', name: 'KL' }, pendingSend: true })
    const { live, send, reread } = await held([theirs])
    live.saved()
    await reread()
    expect(live.status.value).toBe('waitingApproval')
    expect(send).toHaveBeenCalledTimes(1)
  })

  test.each([
    ['delivered', [gone]],
    ['resolved', [{ ...pendingOne, pendingSend: false, resolvedAt: '2026-12-24T00:00:00.000Z' }]],
    ['deleted', [] as MockCommentDto[]],
  ])('ends the wait once the covered comment is %s, and sends what was saved meanwhile', async (_name, after) => {
    const { live, send, comments, refresh, reread } = await held()
    live.saved()
    comments.value = after
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    await reread()
    expect(send).toHaveBeenCalledTimes(2)
  })

  test('gives the request a held send waits on, only while it waits', async () => {
    const { live, comments } = await held()
    expect(live.heldRequestId.value).toBe('req1')
    comments.value = [gone]
    await flush()
    expect(live.heldRequestId.value).toBeNull()
  })

  test('keeps waiting when the list could not be read after a held answer, and captures from the next read', async () => {
    const { live, send, comments, reread } = await setup()
    send.mockResolvedValueOnce({ kind: 'held', requestId: 'req1', unread: true })
    live.toggle(true)
    live.saved()
    await flush()
    live.saved()
    await reread()
    await reread()
    expect(live.status.value).toBe('waitingApproval')
    expect(send).toHaveBeenCalledTimes(1)
    comments.value = [pendingOne]
    await flush()
    await reread()
    expect(live.status.value).toBe('waitingApproval')
    comments.value = [gone]
    await flush()
    await reread()
    expect(send).toHaveBeenCalledTimes(2)
  })

  /** A live send that left a message behind, over the viewer's saved comment `c1`. */
  async function undelivered() {
    const state = await setup()
    state.send.mockResolvedValueOnce({ kind: 'undelivered' })
    state.live.toggle(true)
    state.comments.value = [comment('c1')]
    await flush()
    state.live.saved('c1')
    await flush()
    expect(state.live.status.value).toBe('undelivered')
    return state
  }

  test('forgets an undelivered refusal once the saved comment has been sent', async () => {
    const { live, comments, canSend } = await undelivered()
    comments.value = [gone]
    await flush()
    expect(live.status.value).toBe('idle')
    expect(live.refusal.value).toBeNull()
    canSend.value = false
    await flush()
    expect(live.turnedOff.value).toBe(false)
  })

  test('keeps the refusal while a saved reply leaves its comment unsent', async () => {
    const { live, comments, send } = await setup()
    send.mockResolvedValueOnce({ kind: 'undelivered' })
    live.toggle(true)
    comments.value = [comment('c1', { replies: [comment('r1', { parentId: 'c1' })] })]
    await flush()
    // The page passes the parent's id for a reply: the reply travels with it.
    live.saved('c1')
    await flush()
    comments.value = [...comments.value]
    await flush()
    expect(live.status.value).toBe('undelivered')
  })

  test('shows a comment held by a send that found nothing', async () => {
    const { live, send } = await setup()
    let release: (outcome: SendOutcome) => void = () => undefined
    send.mockImplementationOnce(() => new Promise<SendOutcome>((resolve) => { release = resolve }))
    live.toggle(true)
    live.saved()
    live.saved()
    release({ kind: 'nothing' })
    await flush()
    expect(live.status.value).toBe('heldIdle')
  })

  /** A send left unanswered across off and on, then another save with no open turn. */
  async function unanswered() {
    const state = await setup()
    let release: (outcome: SendOutcome) => void = () => undefined
    state.send.mockImplementationOnce(() => new Promise<SendOutcome>((resolve) => { release = resolve }))
    state.live.toggle(true)
    state.live.saved()
    state.live.toggle(false)
    state.live.toggle(true)
    state.live.saved()
    await state.reread()
    await state.reread()
    return { ...state, answer: async (outcome: SendOutcome) => { release(outcome); await flush() } }
  }

  test.each<[string, SendOutcome]>([
    ['was delivered', { kind: 'sent', n: 1, changed: 0 }],
    ['found nothing', { kind: 'nothing' }],
    ['was refused', { kind: 'refused', error: 'late' }],
    ['was undelivered', { kind: 'undelivered' }],
  ])('sends nothing until the send from before off and on %s, then what was saved once', async (_name, outcome) => {
    const { live, send, refresh, reread, answer } = await unanswered()
    expect(send).toHaveBeenCalledTimes(1)
    expect(live.status.value).toBe('working')
    await answer(outcome)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    await reread()
    await reread()
    expect(send).toHaveBeenCalledTimes(2)
    expect(live.status.value).toBe('idle')
  })

  test('waits for approval when the send from before off and on is held, then sends the later save once', async () => {
    const { live, send, comments, refresh, reread } = await setup()
    let release: (outcome: SendOutcome) => void = () => undefined
    send.mockImplementationOnce(() => new Promise<SendOutcome>((resolve) => { release = resolve }))
    const a = comment('a')
    const b = comment('b')
    live.toggle(true)
    comments.value = [a]
    await flush()
    live.saved('a')
    live.toggle(false)
    live.toggle(true)
    comments.value = [a, b]
    await flush()
    live.saved('b')
    comments.value = [{ ...a, pendingSend: true }, b]
    release({ kind: 'held', requestId: 'req1' })
    await flush()
    expect(send).toHaveBeenCalledTimes(1)
    expect(live.status.value).toBe('waitingApproval')
    expect(live.heldRequestId.value).toBe('req1')
    await reread()
    expect(send).toHaveBeenCalledTimes(1)
    comments.value = [{ ...a, sentAt: '2026-12-24T00:00:00.000Z' }, b]
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
    await reread()
    await reread()
    expect(send).toHaveBeenCalledTimes(2)
  })

  test.each([
    ['still unsent', comment('c1'), 'waitingApproval', 1],
    ['sent', comment('c1', { sentAt: '2026-12-24T00:00:00.000Z' }), 'idle', 2],
  ])('with nothing pending at the first read and the saved comment %s', async (_name, after, status, sends) => {
    const { live, send, comments, reread } = await setup()
    send.mockResolvedValueOnce({ kind: 'held', requestId: 'req1', unread: true })
    live.toggle(true)
    comments.value = [comment('c1')]
    await flush()
    live.saved('c1')
    await flush()
    live.saved()
    comments.value = [after]
    await flush()
    await reread()
    expect(live.status.value).toBe(status)
    expect(send).toHaveBeenCalledTimes(sends)
  })

  test('waits on the comment of an edited reply that was sent for', async () => {
    const { live, send, comments, reread } = await setup()
    send.mockResolvedValueOnce({ kind: 'held', requestId: 'req1', unread: true })
    const thread = comment('c1', { replies: [comment('r1', { parentId: 'c1' })] })
    live.toggle(true)
    comments.value = [thread]
    await flush()
    live.saved('r1')
    await flush()
    comments.value = [{ ...thread }]
    await flush()
    await reread()
    expect(live.status.value).toBe('waitingApproval')
    expect(send).toHaveBeenCalledTimes(1)
  })

  test('sends nothing for a save that resolves after the page was left', async () => {
    const { live, send, readCost } = await setup()
    live.toggle(true)
    app?.unmount()
    app = null
    live.saved()
    expect(send).not.toHaveBeenCalled()
    expect(readCost).toHaveBeenCalledTimes(1)
  })

  test('ignores the answer of a send made before the switch was turned off', async () => {
    const { live, send } = await setup()
    let release: (outcome: SendOutcome) => void = () => undefined
    send.mockImplementationOnce(() => new Promise<SendOutcome>((resolve) => { release = resolve }))
    live.toggle(true)
    live.saved()
    live.toggle(false)
    live.toggle(true)
    release({ kind: 'refused', error: 'late' })
    await flush()
    expect(live.status.value).toBe('idle')
  })

  test.each([
    ['the right to send is lost', (s: Awaited<ReturnType<typeof setup>>) => { s.canSend.value = false }],
    ['the right to comment is lost', (s: Awaited<ReturnType<typeof setup>>) => { s.canComment.value = false }],
    ['the viewer signs out', (s: Awaited<ReturnType<typeof setup>>) => { s.userId.value = null }],
    ['the mock is archived', (s: Awaited<ReturnType<typeof setup>>) => s.reread({ status: 'ARCHIVED' })],
    ['the thread is archived', (s: Awaited<ReturnType<typeof setup>>) => s.reread({ threadArchived: true })],
  ])('turns itself off and drops what was held when %s', async (_name, lose) => {
    const state = await setup()
    state.live.toggle(true)
    await state.reread({ threadTurnOpen: true })
    state.live.saved()
    await lose(state)
    await flush()
    expect(state.live.available.value).toBe(false)
    expect(state.live.on.value).toBe(false)
    expect(state.live.status.value).toBe('idle')
    expect(state.local.getItem(KEY)).toBeNull()
    expect(state.send).not.toHaveBeenCalled()
    expect(state.live.turnedOff.value).toBe(true)
  })

  test('says nothing about turning off when nothing was held', async () => {
    const { live, canSend } = await setup()
    live.toggle(true)
    canSend.value = false
    await flush()
    expect(live.on.value).toBe(false)
    expect(live.turnedOff.value).toBe(false)
  })

  test("says nothing about turning off when the viewer's own hand did it", async () => {
    const { live, reread } = await setup()
    live.toggle(true)
    await reread({ threadTurnOpen: true })
    live.saved()
    live.toggle(false)
    expect(live.turnedOff.value).toBe(false)
  })

  describe('the cost', () => {
    const GAP_MS = 5000
    // `flush` runs on setImmediate.
    beforeEach(() => { jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }) })
    afterEach(() => { jest.useRealTimers() })

    test('is not read while off', async () => {
      const { readCost, reread } = await setup()
      await reread()
      jest.advanceTimersByTime(GAP_MS)
      expect(readCost).not.toHaveBeenCalled()
    })

    test('is read once for the thread changes that come close together, after the last of them', async () => {
      const { live, readCost, reread } = await setup()
      live.toggle(true)
      expect(readCost).toHaveBeenCalledTimes(1)
      await reread()
      await reread()
      await reread()
      expect(readCost).toHaveBeenCalledTimes(1)
      jest.advanceTimersByTime(GAP_MS)
      expect(readCost).toHaveBeenCalledTimes(2)
      jest.advanceTimersByTime(GAP_MS * 3)
      expect(readCost).toHaveBeenCalledTimes(2)
    })

    test('keeps being read during a long run of thread changes', async () => {
      const { live, readCost, reread } = await setup()
      live.toggle(true)
      for (let i = 0; i < 10; i += 1) {
        await reread()
        jest.advanceTimersByTime(GAP_MS / 5)
      }
      expect(readCost).toHaveBeenCalledTimes(3)
    })

    test('is read at once for a thread change after a quiet time', async () => {
      const { live, readCost, reread } = await setup()
      live.toggle(true)
      jest.advanceTimersByTime(GAP_MS)
      expect(readCost).toHaveBeenCalledTimes(1)
      await reread()
      expect(readCost).toHaveBeenCalledTimes(2)
    })

    test('is not read any more once turned off, and at once when turned on again', async () => {
      const { live, readCost, reread } = await setup()
      live.toggle(true)
      await reread()
      live.toggle(false)
      jest.advanceTimersByTime(GAP_MS * 2)
      expect(readCost).toHaveBeenCalledTimes(1)
      live.toggle(true)
      expect(readCost).toHaveBeenCalledTimes(2)
    })

    test('is not read after the page was left', async () => {
      const { live, readCost, reread } = await setup()
      live.toggle(true)
      await reread()
      app?.unmount()
      app = null
      jest.advanceTimersByTime(GAP_MS * 2)
      expect(readCost).toHaveBeenCalledTimes(1)
    })
  })
})
