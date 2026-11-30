import { useFleetFlows } from '~/composables/useFleetFlows'
import type { FleetFlowDto } from '~/lib/fleet-flows'

/**
 * Thread flows list shared by every component on one thread page (the flows panel and Start flow).
 * Concurrent loads for the same thread join one in-flight request, so the page reads the list once.
 */
const inflight = new Map<string, Promise<void>>()

export function useThreadFlows(slug: string, threadId: string) {
  const records = useState<FleetFlowDto[]>(`thread-flows:${slug}:${threadId}`, () => [])
  const flows = useFleetFlows(slug)
  const key = `${slug}:${threadId}`

  function load(): Promise<void> {
    const pending = inflight.get(key)
    if (pending) return pending
    const request = flows.list(1, threadId)
      .then((page) => { records.value = page.records })
      .catch(() => { records.value = [] })
      .finally(() => { inflight.delete(key) })
    inflight.set(key, request)
    return request
  }

  /** Drops the cached list, e.g. when the viewer no longer may read flows (the cache outlives the user). */
  function clear(): void {
    records.value = []
  }

  return { records, load, clear }
}
