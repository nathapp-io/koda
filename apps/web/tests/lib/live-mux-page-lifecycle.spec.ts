import { describe, expect, jest, test } from '@jest/globals'
import { bindPageLifecycle, type PageLifecycleTarget } from '~/lib/live-mux-page-lifecycle'

/** #610: pagehide suspends the tab's live connection; a pageshow that restores the page resumes it. */
function fakeWindow() {
  const listeners: Record<string, Array<(ev: { persisted?: boolean }) => void>> = {}
  const target: PageLifecycleTarget = {
    addEventListener: (type, listener) => {
      listeners[type] = [...(listeners[type] ?? []), listener as (ev: { persisted?: boolean }) => void]
    },
  }
  const fire = (type: string, ev: { persisted?: boolean } = {}) => {
    for (const listener of listeners[type] ?? []) listener(ev)
  }
  return { target, fire, listeners }
}

function fakeMux() {
  return { suspend: jest.fn(), resume: jest.fn() }
}

describe('#610: bindPageLifecycle', () => {
  test('pagehide suspends the mux', () => {
    const w = fakeWindow()
    const mux = fakeMux()
    bindPageLifecycle(mux, w.target)
    w.fire('pagehide', { persisted: false })
    expect(mux.suspend).toHaveBeenCalledTimes(1)
  })

  test('pagehide into the back/forward cache also suspends', () => {
    const w = fakeWindow()
    const mux = fakeMux()
    bindPageLifecycle(mux, w.target)
    w.fire('pagehide', { persisted: true })
    expect(mux.suspend).toHaveBeenCalledTimes(1)
  })

  test('a pageshow that restores the page from the cache resumes the mux', () => {
    const w = fakeWindow()
    const mux = fakeMux()
    bindPageLifecycle(mux, w.target)
    w.fire('pageshow', { persisted: true })
    expect(mux.resume).toHaveBeenCalledTimes(1)
  })

  test('the first pageshow of a fresh load does not resume', () => {
    const w = fakeWindow()
    const mux = fakeMux()
    bindPageLifecycle(mux, w.target)
    w.fire('pageshow', { persisted: false })
    expect(mux.resume).not.toHaveBeenCalled()
  })

  test('registers exactly one pagehide and one pageshow listener', () => {
    const w = fakeWindow()
    bindPageLifecycle(fakeMux(), w.target)
    expect(Object.keys(w.listeners).sort()).toEqual(['pagehide', 'pageshow'])
    expect(w.listeners.pagehide).toHaveLength(1)
    expect(w.listeners.pageshow).toHaveLength(1)
  })
})
