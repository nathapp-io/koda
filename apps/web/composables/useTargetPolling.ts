/**
 * Reads again every 5 seconds while something is still waiting, for at most 2 minutes from the last
 * `restart`. The next wait begins only once a read has answered, so reads never stack up. `gaveUp` is
 * called when the time is over with something still waiting.
 */
import { getCurrentScope, onScopeDispose } from 'vue'

export const TARGET_POLL_INTERVAL_MS = 5_000
export const TARGET_POLL_LIMIT_MS = 120_000

export function useTargetPolling(waiting: () => boolean, read: () => Promise<void>, gaveUp?: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let until = 0
  /** A loop whose generation has passed ends without scheduling again. */
  let generation = 0
  /** Set with the owner gone: a read that answers afterwards must not start a new loop. */
  let disposed = false

  function stop(): void {
    generation += 1
    clearTimeout(timer)
  }

  function schedule(mine: number): void {
    if (mine !== generation || !waiting()) return
    if (Date.now() + TARGET_POLL_INTERVAL_MS > until) {
      gaveUp?.()
      return
    }
    timer = setTimeout(async () => {
      // A failed read leaves the last answer on screen; the next one may succeed.
      await read().catch(() => undefined)
      schedule(mine)
    }, TARGET_POLL_INTERVAL_MS)
  }

  function restart(): void {
    stop()
    if (disposed) return
    until = Date.now() + TARGET_POLL_LIMIT_MS
    schedule(generation)
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      stop()
    })
  }

  return { restart, stop }
}
