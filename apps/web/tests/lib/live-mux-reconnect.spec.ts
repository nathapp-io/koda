import { describe, expect, jest, test } from '@jest/globals'
import { createLiveMux, type LiveMuxDeps } from '~/lib/live-mux'
import { EVENT_SOURCE_CLOSED, type EventSourceLike } from '~/lib/project-event-stream'

class FakeEventSource implements EventSourceLike {
  readyState = 0
  onopen: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  closed = false
  private listeners: Record<string, Array<(ev: { data: string }) => void>> = {}
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener]
  }
  close(): void { this.closed = true; this.readyState = EVENT_SOURCE_CLOSED }
  dispatch(type: string, data = '{}'): void {
    for (const listener of this.listeners[type] ?? []) listener({ data })
  }
}

function setup(onCreate: (source: FakeEventSource) => void = () => {}) {
  const physicals: FakeEventSource[] = []
  let timers: Array<() => void> = []
  const mux = createLiveMux({
    createEventSource: (url): EventSourceLike => {
      const source = new FakeEventSource(url)
      physicals.push(source)
      onCreate(source)
      return source
    },
    setTimer: (fn) => { timers.push(fn); return fn },
    clearTimer: (handle) => { timers = timers.filter((fn) => fn !== handle) },
  } satisfies LiveMuxDeps)
  const runTimers = () => { const pending = timers; timers = []; pending.forEach((fn) => fn()) }
  return { mux, physicals, runTimers }
}

describe('US-007: reconnect when the channel set changes', () => {
  test('AC-1, AC-2: removing a channel replaces the physical source with the remaining channel', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    s.runTimers()
    const old = s.physicals[0]
    if (!old) throw new Error('expected initial physical source')
    project.close()
    s.runTimers()
    expect(old.closed).toBe(true)
    expect(s.physicals.map((source) => source.url)).toEqual([
      '/api/live?channel=me&channel=project%3Aweb', '/api/live?channel=me',
    ])
    expect(me.readyState).toBe(0)
  })

  test('AC-3: remaining source gets reset and errored before replacement creation', () => {
    const order: string[] = []
    const s = setup(() => order.push('created'))
    const me = s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    s.runTimers()
    const onerror = jest.fn(() => { expect(me.readyState).toBe(0); order.push('error') })
    me.onerror = onerror
    order.length = 0
    project.close()
    s.runTimers()
    expect(onerror).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['error', 'created'])
  })

  test('AC-4: remaining virtual source receives open on replacement connection', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    s.runTimers()
    project.close()
    s.runTimers()
    const onopen = jest.fn()
    me.onopen = onopen
    const replacement = s.physicals[1]
    if (!replacement) throw new Error('expected replacement physical source')
    replacement.dispatch('me/@open')
    expect(me.readyState).toBe(1)
    expect(onopen).toHaveBeenCalledTimes(1)
  })

  test('AC-5, AC-6: adding a thread channel replaces source using final channel set', () => {
    const s = setup()
    s.mux.createEventSource('/api/me/events')
    s.runTimers()
    const old = s.physicals[0]
    if (!old) throw new Error('expected initial physical source')
    s.mux.createEventSource('/api/projects/web/threads/th1/events')
    s.runTimers()
    expect(old.closed).toBe(true)
    expect(s.physicals.at(-1)?.url).toBe('/api/live?channel=me&channel=thread%3Aweb%3Ath1')
  })

  test('AC-7: adding a channel resets remaining source before replacement creation', () => {
    const order: string[] = []
    const s = setup(() => order.push('created'))
    const me = s.mux.createEventSource('/api/me/events')
    s.runTimers()
    const onerror = jest.fn(() => { expect(me.readyState).toBe(0); order.push('error') })
    me.onerror = onerror
    order.length = 0
    s.mux.createEventSource('/api/projects/web/threads/th1/events')
    s.runTimers()
    expect(onerror).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['error', 'created'])
  })

  test('AC-8, AC-9: closing the last owner closes physical source without replacement', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    s.runTimers()
    const old = s.physicals[0]
    if (!old) throw new Error('expected initial physical source')
    me.close()
    s.runTimers()
    expect(old.closed).toBe(true)
    expect(s.physicals).toHaveLength(1)
  })

  test('AC-10: create then close in one tick does not churn the transport', () => {
    const s = setup()
    s.mux.createEventSource('/api/me/events')
    s.runTimers()
    const count = s.physicals.length
    const transient = s.mux.createEventSource('/api/projects/web/threads/th1/events')
    transient.close()
    s.runTimers()
    expect(s.physicals).toHaveLength(count)
  })

  test('AC-11: three channel additions in one tick create one physical source', () => {
    const s = setup()
    s.mux.createEventSource('/api/me/events')
    s.mux.createEventSource('/api/projects/web/events')
    s.mux.createEventSource('/api/projects/web/threads/th1/events')
    s.runTimers()
    expect(s.physicals).toHaveLength(1)
    expect(s.physicals[0]?.url).toBe('/api/live?channel=me&channel=project%3Aweb&channel=thread%3Aweb%3Ath1')
  })
})
