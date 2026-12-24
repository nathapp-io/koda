import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { loadSourceModule, webFile } from '../helpers/mount-sfc'
import { mockDto } from '../helpers/mock-fixtures'
import { ApiError } from '~/composables/useApi'
import type { ThreadMocks, ThreadMocksOptions } from '~/composables/useThreadMocks'
import { projectMockApi } from '~/lib/mock-api'
import type { MockApi } from '~/lib/mock-api'

/** useThreadMocks over the real thread event stream; only the connection and the API read are fakes. */

type Listener = (event: { data: string }) => void

function fakeSource() {
  const listeners = new Map<string, Listener>()
  return {
    source: {
      readyState: 1,
      onopen: null,
      onerror: null,
      addEventListener: (type: string, listener: Listener) => { listeners.set(type, listener) },
      close: () => undefined,
    },
    emit: (type: string, fields: Record<string, unknown> = {}): void => {
      const id = `e${Math.random()}`
      listeners.get(type)?.({ data: JSON.stringify({ id, type, threadId: 'th1', at: '2026-12-23T00:00:00.000Z', ...fields }) })
    },
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setImmediate(resolve) })
}

function mountMocks(get: jest.Mock, options?: ThreadMocksOptions) {
  const live = fakeSource()
  const { useThreadMocks } = loadSourceModule(
    webFile('composables', 'useThreadMocks.ts'),
    { useApi: () => ({ $api: { get } }), useAuth: () => ({ refreshSession: async () => 'ok' }) },
    { '~/composables/useLiveMux': { useLiveMux: () => ({ createEventSource: () => live.source }) } },
  ) as { useThreadMocks: (door: MockApi, options?: ThreadMocksOptions) => ThreadMocks }
  let state: ThreadMocks | undefined
  const host = Vue.defineComponent({
    setup() {
      state = useThreadMocks(projectMockApi('web', 'th1'), options)
      return () => Vue.h('div')
    },
  })
  const hostApp = Vue.createRenderer<object, object>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText: () => undefined,
    setElementText: () => undefined, insert: () => undefined, remove: () => undefined, patchProp: () => undefined,
    parentNode: () => null, nextSibling: () => null,
  }).createApp(host)
  hostApp.mount({})
  return { live, state: (): ThreadMocks => state as ThreadMocks, unmount: () => hostApp.unmount() }
}

describe('useThreadMocks', () => {
  const g = globalThis as { EventSource?: unknown }
  beforeAll(() => { g.EventSource = class {} })
  afterAll(() => { delete g.EventSource })

  test('reads again on a thread event and on a resync, never on a message event', async () => {
    const get = jest.fn(async () => [mockDto()])
    const mocks = mountMocks(get)
    await settle()
    expect(get).toHaveBeenCalledTimes(1)

    mocks.live.emit('message', { messageId: 'm1' })
    await settle()
    expect(get).toHaveBeenCalledTimes(1)

    mocks.live.emit('thread')
    await settle()
    expect(get).toHaveBeenCalledTimes(2)

    mocks.live.emit('ready')
    await settle()
    expect(get).toHaveBeenCalledTimes(3)
    mocks.unmount()
  })

  test.each([
    ['the envelope refusal', new ApiError(40003, 'Forbidden', undefined, 403)],
    ['a bare 403', Object.assign(new Error('Forbidden'), { status: 403 })],
  ])('stops reading after %s', async (_label, refusal) => {
    const get = jest.fn(async () => { throw refusal })
    const mocks = mountMocks(get)
    await settle()
    for (let i = 0; i < 3; i += 1) {
      mocks.live.emit('thread')
      await settle()
    }
    await mocks.state().load()
    expect(get).toHaveBeenCalledTimes(1)
    expect(mocks.state().mocks.value).toEqual([])
    mocks.unmount()
  })

  test('drops the follow-up read asked for while the refused one was in flight', async () => {
    const get = jest.fn(async () => { throw new ApiError(40003, 'Forbidden', undefined, 403) })
    const mocks = mountMocks(get)
    mocks.live.emit('thread')
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
    mocks.unmount()
  })

  test('reads nothing until the person may, then reads once', async () => {
    const allowed = Vue.ref(false)
    const get = jest.fn(async () => [mockDto()])
    const mocks = mountMocks(get, { allowed: () => allowed.value })
    await settle()
    mocks.live.emit('thread')
    await mocks.state().load()
    expect(get).not.toHaveBeenCalled()

    allowed.value = true
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
    expect(mocks.state().mocks.value).toHaveLength(1)
    mocks.unmount()
  })

  test("follows the page's own subscription and opens no stream of its own", async () => {
    const get = jest.fn(async () => [mockDto()])
    let changed: (() => void) | null = null
    const unsubscribe = jest.fn()
    const mocks = mountMocks(get, { subscribe: (listener) => { changed = listener; return unsubscribe } })
    await settle()
    mocks.live.emit('thread')
    await settle()
    expect(get).toHaveBeenCalledTimes(1)

    ;(changed as unknown as () => void)()
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
    mocks.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  test('keeps reading after a failure that is not a refusal', async () => {
    const get = jest.fn(async () => { throw new ApiError(404, 'Not found', undefined, 404) })
    const mocks = mountMocks(get)
    await settle()
    mocks.live.emit('thread')
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
    mocks.unmount()
  })
})
