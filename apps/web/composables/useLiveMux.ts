/**
 * US-009 (web-live-single-stream): the per-tab live multiplexer.
 *
 * One module singleton per browser tab, created on first call. The four production stream adapters
 * (`useUserEvents`, `useProjectEvents`, `useThread`, `useWorkspaceThread`) pass
 * `url => useLiveMux().createEventSource(url)` as their `createEventSource` dependency, so every live stream
 * a page opens rides one physical `/api/live` connection instead of one EventSource each.
 *
 * Client-only in effect, never in construction: it is only reached from `onMounted`, and it resolves the global
 * `EventSource` each time it opens a physical source, so importing the module on the server costs nothing and an
 * environment without `EventSource` opens no connection instead of throwing.
 *
 * #610: in a browser the mux also follows the page lifecycle (`bindPageLifecycle`): `pagehide` closes the
 * connection and a page restored from the back/forward cache reconnects.
 */
import { createLiveMux, type LiveMux } from '~/lib/live-mux'
import { bindPageLifecycle } from '~/lib/live-mux-page-lifecycle'
import type { EventSourceLike } from '~/lib/project-event-stream'

/** What a physical connection becomes when the environment has no `EventSource`: it never opens, never fails. */
function inertSource(): EventSourceLike {
  return {
    readyState: 0,
    onopen: null,
    onerror: null,
    addEventListener: () => undefined,
    close: () => undefined,
  }
}

let mux: LiveMux | null = null

/** The tab's one multiplexer; the first call creates it, later calls return the same object. */
export function useLiveMux(): LiveMux {
  if (mux) return mux
  const created = createLiveMux({
    createEventSource: (url) => {
      // Resolved per open, not captured at module load: SSR has no EventSource and a test installs its stub late.
      if (typeof EventSource === 'undefined') return inertSource()
      return new EventSource(url) as unknown as EventSourceLike
    },
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  })
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    bindPageLifecycle(created, window)
  }
  mux = created
  return created
}
