import { describe, expect, test } from '@jest/globals'
import { createLiveMux } from '~/lib/live-mux'
import type { EventSourceLike } from '~/lib/project-event-stream'

/**
 * Pre-release review R1/R2: when every channel of the merged connection is refused, the server ends the
 * response normally, and a browser EventSource reopens an ended stream by itself every few seconds. The
 * mux must close that physical connection so the stream clients' own backoff decides when to retry, and a
 * tab whose stream clients have all stopped must hold no connection at all.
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
  close(): void { this.closed = true; this.readyState = 2 }
  dispatch(type: string, data = '{}'): void {
    for (const listener of this.listeners[type] ?? []) listener({ data })
  }
}

function setup() {
  const physicals: FakeEventSource[] = []
  let timers: Array<() => void> = []
  const mux = createLiveMux({
    createEventSource: (url) => {
      const source = new FakeEventSource(url)
      physicals.push(source)
      return source
    },
    setTimer: (fn) => { timers.push(fn); return fn },
    clearTimer: (handle) => { timers = timers.filter(fn => fn !== handle) },
  })
  return { mux, physicals, runTimers: () => { const due = timers; timers = []; due.forEach(fn => fn()) } }
}

describe('live mux when every channel is refused (R1, R2)', () => {
  test('R1: the physical connection is closed once its last channel is refused', () => {
    const s = setup()
    s.mux.createEventSource('/api/me/events')
    s.mux.createEventSource('/api/projects/web/events')
    s.runTimers()
    const first = s.physicals[0]
    if (!first) throw new Error('expected a physical source')

    first.dispatch('me/@closed', '{"status":401}')
    expect(first.closed).toBe(false)
    first.dispatch('project:web/@closed', '{"status":401}')

    // Left open, the browser would reopen the ended response on its own, outside any backoff.
    expect(first.closed).toBe(true)
    s.runTimers()
    expect(s.physicals).toHaveLength(1)
  })

  test('R1: a stream client reopening after the refusal gets a fresh connection', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    s.runTimers()
    s.physicals[0]?.dispatch('me/@closed', '{"status":502}')
    expect(s.physicals[0]?.closed).toBe(true)

    me.close()
    s.mux.createEventSource('/api/me/events')
    s.runTimers()

    expect(s.physicals).toHaveLength(2)
    expect(s.physicals[1]?.closed).toBe(false)
  })

  test('R2: closing every already-refused source leaves no physical connection open', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    s.runTimers()
    const first = s.physicals[0]
    if (!first) throw new Error('expected a physical source')
    first.dispatch('me/@open')
    first.dispatch('project:web/@closed', '{"status":403}')
    expect(first.closed).toBe(false)

    // The project client gave up (its source is already closed by @closed), then the bell unmounts.
    project.close()
    me.close()
    s.runTimers()

    expect(first.closed).toBe(true)
    expect(s.physicals).toHaveLength(1)
  })
})
