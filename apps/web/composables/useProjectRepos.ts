import { ref, watch } from 'vue'
import { apiPath } from '~/lib/api-path'
import { FLEET_LIST_SIZE } from '~/lib/fleet-types'
import type { FleetPage, FleetRepo } from '~/lib/fleet-types'

/**
 * Project-scoped repo list; deliberately independent of the global admin registry.
 *
 * `load()` reads the first page; `loadMore()` reads the next one and appends it, so a project with
 * more repositories than one page (the API's maximum, `FLEET_LIST_SIZE`) can still be walked to the
 * end — a repository on page two is reachable, not just announced.
 */
export function useProjectRepos(projectSlug: () => string) {
  const { $api } = useApi()
  const repos = ref<FleetRepo[]>([])
  const hasMore = ref(false)
  const loadFailed = ref(false)
  const pending = ref(false)
  const loadingMore = ref(false)
  const createdRepos = new Map<string, FleetRepo>()
  /** The page `repos` currently holds; `loadMore` reads the next one. */
  let loadedPage = 1
  let requestGeneration = 0

  // A page instance can be reused as Nuxt navigates between project slugs.
  watch(projectSlug, () => {
    requestGeneration += 1
    repos.value = []
    createdRepos.clear()
    hasMore.value = false
    loadFailed.value = false
    pending.value = false
    loadingMore.value = false
    loadedPage = 1
  }, { immediate: true, flush: 'sync' })

  function readPage(slug: string, page: number): Promise<FleetPage<FleetRepo>> {
    // The first page keeps the documented query; later pages add the page number.
    const query: Record<string, string> = { size: String(FLEET_LIST_SIZE) }
    if (page > 1) query.current = String(page)
    return $api.get<FleetPage<FleetRepo>>(apiPath`/projects/${slug}/fleet/repos`, { query })
  }

  async function load(): Promise<void> {
    const slug = projectSlug()
    const generation = ++requestGeneration
    pending.value = true
    // This first-page read supersedes pagination; its stale finally cannot clear the flag.
    loadingMore.value = false
    loadFailed.value = false
    try {
      const page = await readPage(slug, 1)
      if (generation !== requestGeneration || slug !== projectSlug()) return
      const rows = new Map(page.records.map((repo) => [repo.id, repo]))
      for (const [id, repo] of createdRepos) rows.set(id, repo)
      repos.value = [...rows.values()]
      hasMore.value = page.hasNext
      loadedPage = 1
    } catch (error: unknown) {
      if (generation !== requestGeneration || slug !== projectSlug()) return
      loadFailed.value = true
      throw error
    } finally {
      if (generation === requestGeneration && slug === projectSlug()) pending.value = false
    }
  }

  /**
   * Append the next page. The rows already listed stay, and a rejection is the caller's to present:
   * nothing is appended and `hasMore` keeps pointing at the page that still has to be read.
   */
  async function loadMore(): Promise<void> {
    if (pending.value || loadingMore.value || !hasMore.value) return
    const slug = projectSlug()
    const generation = requestGeneration
    const nextPage = loadedPage + 1
    loadingMore.value = true
    try {
      const page = await readPage(slug, nextPage)
      if (generation !== requestGeneration || slug !== projectSlug()) return
      const rows = new Map(repos.value.map((repo) => [repo.id, repo]))
      for (const repo of page.records) rows.set(repo.id, repo)
      repos.value = [...rows.values()]
      hasMore.value = page.hasNext
      loadedPage = nextPage
    } finally {
      if (generation === requestGeneration && slug === projectSlug()) loadingMore.value = false
    }
  }

  function append(repo: FleetRepo): void {
    createdRepos.set(repo.id, repo)
    if (repos.value.some((item) => item.id === repo.id)) {
      repos.value = repos.value.map((item) => item.id === repo.id ? repo : item)
      return
    }
    repos.value = [...repos.value, repo]
  }

  return { repos, hasMore, loadFailed, pending, loadingMore, load, loadMore, append }
}
