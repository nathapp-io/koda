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
    const holder: { request?: Promise<void> } = {}
    /**
     * Branch fix B7: the thread's flows span pages, and a live flow can sit behind enough newer completed flows to
     * fall off the first 20. Read every page so status selection and liveCount see the whole thread, keeping the
     * first request's shape (`current=1&size=20`) unchanged.
     */
    const collect = async (): Promise<FleetFlowDto[] | null> => {
      const first = await flows.list(1, threadId)
      if (inflight.get(key) !== holder.request) return null
      const all = [...first.records]
      const seen = new Set<number>([first.current])
      let page = first
      while (page.hasNext) {
        const next = await flows.list(page.current + 1, threadId)
        if (inflight.get(key) !== holder.request) return null
        if (seen.has(next.current)) break
        seen.add(next.current)
        all.push(...next.records)
        if (next.records.length === 0 || !next.hasNext) break
        page = next
      }
      return all
    }
    const request = collect()
      .then((all) => {
        if (all !== null && inflight.get(key) === request) records.value = all
      })
      .catch(() => {
        if (inflight.get(key) === request) records.value = []
      })
      .finally(() => {
        if (inflight.get(key) === request) inflight.delete(key)
      })
    holder.request = request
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
