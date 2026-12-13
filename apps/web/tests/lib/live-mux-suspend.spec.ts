import { describe, expect, test } from '@jest/globals'
import { createLiveMux, type LiveMuxDeps } from '~/lib/live-mux'
import { EVENT_SOURCE_CLOSED, type EventSourceLike } from '~/lib/project-event-stream'

/**
 * #610: a page that is being unloaded closes its live connection at once, so on plain HTTP/1.1 its socket does
 * not hold one of the browser's six per-host slots while the next document loads. A page restored from the
 * back/forward cache resumes and reconnects.
 */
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

function setup() {
  const physicals: FakeEventSource[] = []
  let timers: Array<() => void> = []
  const mux = createLiveMux({
    createEventSource: (url): EventSourceLike => {
      const source = new FakeEventSource(url)
      physicals.push(source)
      return source
    },
    setTimer: (fn) => { timers.push(fn); return fn },
    clearTimer: (handle) => { timers = timers.filter((fn) => fn !== handle) },
  } satisfies LiveMuxDeps)
  const runTimers = () => { const pending = timers; timers = []; pending.forEach((fn) => fn()) }
  return { mux, physicals, runTimers, pendingTimers: () => timers.length }
}

describe('#610: suspend and resume the physical connection', () => {
  test('suspend closes the physical source at once', () => {
    const s = setup()
    s.mux.createEventSource('/api/me/events')
    s.runTimers()
    s.mux.suspend()
    expect(s.physicals[0]?.closed).toBe(true)
  })

  test('suspend leaves open virtual sources reconnecting and errors them once', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    let errors = 0
    me.onerror = () => { errors += 1 }
    s.runTimers()
    s.physicals[0]?.dispatch('me/@open')
    expect(me.readyState).toBe(1)
    s.mux.suspend()
    expect(me.readyState).toBe(0)
    expect(errors).toBe(1)
  })

  test('suspend cancels a pending connect so nothing opens while the page is hidden', () => {
    const s = setup()
    s.mux.createEventSource('/api/me/events')
    s.mux.suspend()
    s.runTimers()
    expect(s.physicals).toHaveLength(0)
  })

  test('a source created while suspended does not connect until resume', () => {
    const s = setup()
    s.mux.suspend()
    s.mux.createEventSource('/api/me/events')
    s.runTimers()
    expect(s.physicals).toHaveLength(0)
    s.mux.resume()
    s.runTimers()
    expect(s.physicals.map((p) => p.url)).toEqual(['/api/live?channel=me'])
  })

  test('resume reconnects the channels still in use and the next @open reaches the source', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    let opens = 0
    me.onopen = () => { opens += 1 }
    s.runTimers()
    s.mux.suspend()
    s.mux.resume()
    s.runTimers()
    expect(s.physicals.map((p) => p.url)).toEqual([
      '/api/live?channel=me&channel=project%3Aweb',
      '/api/live?channel=me&channel=project%3Aweb',
    ])
    s.physicals[1]?.dispatch('me/@open')
    expect(me.readyState).toBe(1)
    expect(opens).toBe(1)
    expect(project.readyState).toBe(0)
  })

  test('resume without any open source opens nothing', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    s.runTimers()
    s.mux.suspend()
    me.close()
    s.mux.resume()
    s.runTimers()
    expect(s.physicals).toHaveLength(1)
  })

  test('resume without a prior suspend changes nothing', () => {
    const s = setup()
    s.mux.createEventSource('/api/me/events')
    s.runTimers()
    s.mux.resume()
    expect(s.pendingTimers()).toBe(0)
    expect(s.physicals).toHaveLength(1)
    expect(s.physicals[0]?.closed).toBe(false)
  })

  test('suspend during a pending rejoin errors each owner once, and resume reopens without a second error', () => {
    const s = setup()
    const first = s.mux.createEventSource('/api/me/events')
    let firstErrors = 0
    first.onerror = () => { firstErrors += 1 }
    s.runTimers()
    s.physicals[0]?.dispatch('me/@open')
    // A second source joins after the channel's @open: that schedules a rejoin (a replacement connection).
    const second = s.mux.createEventSource('/api/me/events')
    s.mux.suspend()
    expect(firstErrors).toBe(1)
    s.runTimers()
    expect(s.physicals).toHaveLength(1)
    s.mux.resume()
    s.runTimers()
    expect(firstErrors).toBe(1)
    expect(s.physicals.map((p) => p.url)).toEqual(['/api/live?channel=me', '/api/live?channel=me'])
    s.physicals[1]?.dispatch('me/@open')
    expect(first.readyState).toBe(1)
    expect(second.readyState).toBe(1)
  })

  test('a closed virtual source is not errored by suspend', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    s.runTimers()
    let errors = 0
    me.onerror = () => { errors += 1 }
    me.close()
    s.mux.suspend()
    expect(errors).toBe(0)
    expect(me.readyState).toBe(EVENT_SOURCE_CLOSED)
  })
})
