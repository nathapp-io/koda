/**
 * Fleet S5b 1d (US-004): the signed-in user's own workspace threads.
 *
 * Thin client over the top-level GET /threads (workspace-threads.controller.ts): the API is the
 * authority on which threads exist and whether threads are enabled at all, and it already scopes
 * the list to the caller's own threads, so there is no project slug and no membership question.
 * The page owns the ACTIVE/CLOSED/ARCHIVED tabs via `status` (R3-23).
 *
 * A user can own more threads than one page holds, so the list pages like the member list does:
 * `load()` replaces the list with page 1 (and resets pagination), `loadMore()` appends the next
 * page. The API's `/threads` list answers no `total`/`hasNext`, only `items`, so a page that comes
 * back full is the signal that older threads may sit behind it (B2).
 */
import { ref } from 'vue'
import type { ThreadListStatus } from '~/lib/thread-list'
import type { ThreadDto } from '~/lib/thread-types'
import type { Ref } from 'vue'

/** The API's maximum `size` (workspace-threads.controller.ts): the widest page one read may ask for. */
const PAGE_SIZE = 100

/** One page of the personal list: the rows plus the kill switch the API reports with them. */
interface ThreadPage {
  items: ThreadDto[]
  threadsEnabled: boolean
}

type ThreadStatus = ThreadListStatus

export interface WorkspaceThreadList {
  threads: Ref<ThreadDto[]>
  threadsEnabled: Ref<boolean>
  status: Ref<ThreadStatus>
  /** The page the list currently holds: `load()` resets it to 1, `loadMore()` advances it. */
  current: Ref<number>
  /** True when the last page came back full, so older threads may sit behind it. */
  hasNext: Ref<boolean>
  loadingMore: Ref<boolean>
  /** Resolves `false` when a newer `load()` overtook this one and its page was discarded. */
  load: (status?: ThreadStatus) => Promise<boolean>
  loadMore: () => Promise<void>
}

/** The caller's workspace threads; `load()` defaults to the active ones and starts at page 1. */
export function useWorkspaceThreads(): WorkspaceThreadList {
  const { $api } = useApi()
  const threads = ref<ThreadDto[]>([])
  const threadsEnabled = ref(true)
  const status = ref<ThreadStatus>('ACTIVE')
  const current = ref(1)
  const hasNext = ref(false)
  const loadingMore = ref(false)

  /**
   * Bumped by every `load()`. A `loadMore()` remembers the generation it started in: a reload (of
   * either status) while that read is in flight means the rows it carries no longer sit behind the
   * pages the list holds, so they are dropped instead of appended (B2).
   */
  let generation = 0

  /**
   * One page of the list. Page 1 sends no `page`: the API defaults to it, and the first read stays
   * exactly `{ status, size }` (US-004 AC-6).
   */
  function fetchPage(next: ThreadStatus, pageNumber: number): Promise<ThreadPage> {
    const query: Record<string, string> = { status: next, size: String(PAGE_SIZE) }
    if (pageNumber > 1) query.page = String(pageNumber)
    return $api.get<ThreadPage>('/threads', { query })
  }

  /**
   * Resolves `true` when this read's page 1 became the list, `false` when a newer `load()` overtook
   * it and it was discarded, so a caller acts (for example on the URL) only on the list it shows.
   */
  const load = async (next: ThreadStatus = 'ACTIVE'): Promise<boolean> => {
    const mine = ++generation
    const response = await fetchPage(next, 1)
    // A newer load() owns the list now: its page 1 is the one that counts.
    if (generation !== mine) return false
    threads.value = response.items
    threadsEnabled.value = response.threadsEnabled
    status.value = next
    current.value = 1
    hasNext.value = response.items.length === PAGE_SIZE
    return true
  }

  /** Append the page after the one held; a no-op when the last page was not full. */
  const loadMore = async (): Promise<void> => {
    if (loadingMore.value || !hasNext.value) return
    const next = current.value + 1
    const mine = generation
    loadingMore.value = true
    try {
      const response = await fetchPage(status.value, next)
      // A load() ran while this read was in flight (a status switch, or a reload of the same
      // status): its rows belong behind a page 1 that is no longer there to be skipped.
      if (generation !== mine) return
      threads.value = [...threads.value, ...response.items]
      threadsEnabled.value = response.threadsEnabled
      current.value = next
      hasNext.value = response.items.length === PAGE_SIZE
    }
    finally {
      loadingMore.value = false
    }
  }

  return { threads, threadsEnabled, status, current, hasNext, loadingMore, load, loadMore }
}
