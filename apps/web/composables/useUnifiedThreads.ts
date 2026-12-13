import { ref } from 'vue'
import type { ThreadListStatus } from '~/lib/thread-list'
import type { ThreadDto } from '~/lib/thread-types'

export type UnifiedThreadScope = 'all' | 'personal' | 'projects'
export interface UnifiedThread extends ThreadDto {
  projectSlug: string | null
  projectName: string | null
}
export interface UnifiedThreadFilter {
  scope?: UnifiedThreadScope
  q?: string
}
interface HistoryQuery {
  status: ThreadListStatus
  scope: UnifiedThreadScope
  q?: string
}
interface ThreadPage {
  items: UnifiedThread[]
  threadsEnabled: boolean
  hasNext: boolean
}

/** One server-filtered page across authorized projects and the current principal's private threads. */
export function useUnifiedThreads() {
  const { $api } = useApi()
  const threads = ref<UnifiedThread[]>([])
  const status = ref<ThreadListStatus>('ACTIVE')
  const current = ref(1)
  const threadsEnabled = ref(true)
  const hasNext = ref(false)
  const loadingMore = ref(false)
  let generation = 0
  let applied: HistoryQuery = { status: 'ACTIVE', scope: 'all' }

  async function fetchPage(query: HistoryQuery, page: number, version: number): Promise<boolean> {
    let result: ThreadPage
    try {
      result = await $api.get<ThreadPage>('/threads/history', { query: { ...query, page: String(page), size: '20' } })
    }
    catch (error) {
      if (version !== generation) return false
      throw error
    }
    if (version !== generation) return false
    const prior = page === 1 ? [] : threads.value
    const ids = new Set(prior.map(row => row.id))
    threads.value = [...prior, ...result.items.filter(row => !ids.has(row.id))]
    applied = query
    current.value = page
    threadsEnabled.value = result.threadsEnabled
    status.value = query.status
    hasNext.value = result.hasNext
    return true
  }

  function load(next: ThreadListStatus = 'ACTIVE', filter: UnifiedThreadFilter = {}) {
    const q = filter.q?.trim()
    hasNext.value = false
    loadingMore.value = false
    threads.value = []
    return fetchPage({ status: next, scope: filter.scope ?? 'all', ...(q ? { q } : {}) }, 1, ++generation)
  }

  async function loadMore(): Promise<void> {
    if (!hasNext.value || loadingMore.value) return
    const version = generation
    loadingMore.value = true
    try {
      await fetchPage(applied, current.value + 1, version)
    }
    finally {
      if (version === generation) loadingMore.value = false
    }
  }

  return { threads, status, current, threadsEnabled, hasNext, loadingMore, load, loadMore }
}
