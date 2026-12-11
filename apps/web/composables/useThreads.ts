/**
 * Fleet S5a §4 (US-003): the thread list for one project.
 *
 * Thin client over GET /projects/:slug/threads: the API is the authority on which threads exist
 * and whether threads are enabled at all. The page owns the ACTIVE/CLOSED/ARCHIVED tabs via `status`
 * (R3-23: Closed is its own tab, so Active no longer lists threads whose session ended).
 *
 * A user can switch that toggle faster than the API answers, so this mirrors
 * `useWorkspaceThreads` (fleet S5b 1d): `load()` keeps a generation counter and reports whether its
 * read applied, so an overtaken read writes nothing and its caller does not act on it (koda#294).
 */
import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import type { ThreadListStatus } from '~/lib/thread-list'
import type { ThreadDto } from '~/lib/thread-types'
import type { Ref } from 'vue'

/** R3-23: the list's tabs, from `lib/thread-list.ts` (ACTIVE / CLOSED / ARCHIVED). */
type ThreadStatus = ThreadListStatus

const PAGE_SIZE = 100

export interface ThreadList {
  threads: Ref<ThreadDto[]>
  threadsEnabled: Ref<boolean>
  status: Ref<ThreadStatus>
  current: Ref<number>
  hasNext: Ref<boolean>
  loadingMore: Ref<boolean>
  loadMore: () => Promise<void>
  /** Resolves `true` when this read filled the list, `false` when a newer `load()` overtook it. */
  load: (status?: ThreadStatus, filter?: { q?: string; mine?: boolean }) => Promise<boolean>
}

/** The thread list for a project; `load()` defaults to the active threads. */
export function useThreads(slug: string): ThreadList {
  const { $api } = useApi()
  const threads = ref<ThreadDto[]>([])
  const threadsEnabled = ref(true)
  const status = ref<ThreadStatus>('ACTIVE')
  const current = ref(1)
  const hasNext = ref(false)
  const loadingMore = ref(false)

  /** Bumped by every `load()`: the read that started last is the one whose answer counts. */
  let generation = 0
  let activeFilter: { q?: string; mine?: boolean } = {}

  /**
   * Resolves `true` when this read filled the list, `false` when a newer `load()` overtook it and it
   * wrote nothing — not the rows, not the kill switch, not the status (koda#294). An overtaken read
   * that fails still rejects: the caller is told, and the generation guard alone keeps its writes off.
   */
  const load = async (next: ThreadStatus = 'ACTIVE', filter: { q?: string; mine?: boolean } = {}): Promise<boolean> => {
    activeFilter = { ...(filter.q?.trim() ? { q: filter.q.trim() } : {}), ...(filter.mine ? { mine: true } : {}) }
    const query = { status: next, size: String(PAGE_SIZE), ...(activeFilter.q ? { q: activeFilter.q } : {}), ...(activeFilter.mine ? { mine: '1' } : {}) }
    const mine = ++generation
    loadingMore.value = false
    const response = await $api.get<{ items: ThreadDto[]; threadsEnabled: boolean }>(
      apiPath`/projects/${slug}/threads`,
      { query },
    )
    // A newer load() owns the list now: its answer is the one on screen.
    if (generation !== mine) return false
    threads.value = response.items
    threadsEnabled.value = response.threadsEnabled
    status.value = next
    current.value = 1
    hasNext.value = response.items.length === PAGE_SIZE
    return true
  }

  const loadMore = async (): Promise<void> => {
    if (loadingMore.value || !hasNext.value) return
    const next = current.value + 1
    const mine = generation
    loadingMore.value = true
    try {
      const response = await $api.get<{ items: ThreadDto[]; threadsEnabled: boolean }>(
        apiPath`/projects/${slug}/threads`,
        { query: { status: status.value, size: String(PAGE_SIZE), page: String(next), ...(activeFilter.q ? { q: activeFilter.q } : {}), ...(activeFilter.mine ? { mine: '1' } : {}) } },
      )
      if (generation !== mine) return
      threads.value = [...threads.value, ...response.items]
      threadsEnabled.value = response.threadsEnabled
      current.value = next
      hasNext.value = response.items.length === PAGE_SIZE
    } catch (error) {
      if (generation === mine) throw error
    } finally {
      if (generation === mine) loadingMore.value = false
    }
  }

  return { threads, threadsEnabled, status, current, hasNext, loadingMore, load, loadMore }
}
