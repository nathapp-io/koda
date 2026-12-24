import { afterEach, describe, expect, jest, test } from '@jest/globals'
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
  const send = jest.fn(async (_options?: unknown): Promise<SendOutcome> => ({ kind: 'sent', n: 1 }))
  const readCost = jest.fn(async () => undefined)
  const userId = ref<string | null>('u1')
  const canComment = ref(true)
  const canSend = ref(true)
  const mod = loadSourceModule(webFile('composables', 'useMockLiveEdit.ts'), { useI18n: enI18n })
  const use = mod.useMockLiveEdit as (slug: string, id: string, deps: MockLiveEditDeps) => MockLiveEdit
  let live!: MockLiveEdit
  app = mountSetup(() => {
    live = use('acme', 'mk1', { store: { send, comments }, mock, userId, canComment, canSend, readCost })
  })
  const reread = async (over: Partial<MockDto> = {}): Promise<void> => {
    mock.value = mockDto({ status: 'ACTIVE', threadTurnOpen: false, ...options.mock, ...over })
    await flush()
  }
  await reread()
  return { live, local, mock, comments, send, readCost, userId, canComment, canSend, reread }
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
    expect(send).toHaveBeenCalledWith({ mine: true, userId: 'u1' })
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

  test('reads a mock from an older API, without the field, as no open turn', async () => {
    const { live, send } = await setup({ mock: { threadTurnOpen: undefined } })
    live.toggle(true)
    live.saved()
    expect(send).toHaveBeenCalledTimes(1)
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

  test('treats an undelivered message as a refusal', async () => {
    const { live, send } = await setup()
    send.mockResolvedValueOnce({ kind: 'undelivered' })
    live.toggle(true)
    live.saved()
    await flush()
    expect(live.status.value).toBe('refused')
    expect(live.refusal.value).toBe('Nothing was sent: the message did not reach the agent. Try again.')
  })

  test("waits for approval until the viewer's comments are no longer pending", async () => {
    const { live, send, comments, reread } = await setup()
    const pending = comment('c1', { author: { type: 'USER', id: 'u1', name: 'Mei' }, pendingSend: true })
    send.mockImplementationOnce(async () => {
      comments.value = [pending]
      return { kind: 'held', requestId: 'req1' }
    })
    live.toggle(true)
    live.saved()
    await flush()
    live.saved()
    await reread()
    expect(live.status.value).toBe('waitingApproval')
    expect(send).toHaveBeenCalledTimes(1)
    comments.value = [{ ...pending, pendingSend: false, sentAt: '2026-12-24T00:00:00.000Z' }]
    await flush()
    await reread()
    expect(send).toHaveBeenCalledTimes(2)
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
  })

  test('reads the cost after each thread change only while on', async () => {
    const { live, readCost, reread } = await setup()
    await reread()
    expect(readCost).not.toHaveBeenCalled()
    live.toggle(true)
    await reread()
    await reread()
    expect(readCost).toHaveBeenCalledTimes(3)
  })
})
