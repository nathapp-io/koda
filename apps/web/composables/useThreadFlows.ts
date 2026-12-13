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
    const request: Promise<void> = flows.list(1, threadId)
      .then((page) => {
        if (inflight.get(key) === request) records.value = page.records
      })
      .catch(() => {
        if (inflight.get(key) === request) records.value = []
      })
      .finally(() => {
        if (inflight.get(key) === request) inflight.delete(key)
      })
    inflight.set(key, request)
    return request
  }

  /** A successful write supersedes any list read started before the flow existed. */
  function recordCreated(flow: FleetFlowDto): void {
    inflight.delete(key)
    records.value = [flow, ...records.value.filter(row => row.id !== flow.id)]
  }

  /** Drops the cached list, e.g. when the viewer no longer may read flows (the cache outlives the user). */
  function clear(): void {
    inflight.delete(key)
    records.value = []
  }

  return { records, load, recordCreated, clear }
}
