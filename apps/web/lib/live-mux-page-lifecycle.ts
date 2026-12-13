/**
 * #610: ties the tab's live multiplexer to the page lifecycle.
 *
 * On plain HTTP/1.1 a browser allows six sockets per host, and an unloaded document's `/api/live` socket can
 * stay open for 20-40 s, so the next document's requests queue behind it. Closing the connection on `pagehide`
 * frees the socket at once. A page restored from the back/forward cache fires `pageshow` with `persisted`, and
 * then reconnects. HTTPS with HTTP/2 at the proxy is the real fix (deployments/example); this only shortens the
 * stall where a deployment still serves HTTP/1.1.
 */
import type { LiveMux } from '~/lib/live-mux'

interface PageTransitionEventLike {
  readonly persisted?: boolean
}

export interface PageLifecycleTarget {
  addEventListener: (type: 'pagehide' | 'pageshow', listener: (ev: PageTransitionEventLike) => void) => void
}

export function bindPageLifecycle(mux: Pick<LiveMux, 'suspend' | 'resume'>, target: PageLifecycleTarget): void {
  target.addEventListener('pagehide', () => mux.suspend())
  target.addEventListener('pageshow', (ev) => {
    if (ev.persisted) mux.resume()
  })
}
