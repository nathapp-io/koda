import { ref, watch } from 'vue'
import { apiPath } from '~/lib/api-path'
import { FLEET_LIST_SIZE } from '~/lib/fleet-types'
import type { FleetPage, FleetRepo } from '~/lib/fleet-types'

/** Project-scoped repo list; deliberately independent of the global admin registry. */
export function useProjectRepos(projectSlug: () => string) {
  const { $api } = useApi()
  const repos = ref<FleetRepo[]>([])
  const hasMore = ref(false)
  const loadFailed = ref(false)
  const pending = ref(false)
  const createdRepos = new Map<string, FleetRepo>()
  let requestGeneration = 0

  // A page instance can be reused as Nuxt navigates between project slugs.
  watch(projectSlug, () => {
    requestGeneration += 1
    repos.value = []
    createdRepos.clear()
    hasMore.value = false
    loadFailed.value = false
    pending.value = false
  }, { immediate: true, flush: 'sync' })

  async function load(): Promise<void> {
    const slug = projectSlug()
    const generation = ++requestGeneration
    pending.value = true
    loadFailed.value = false
    try {
      const page = await $api.get<FleetPage<FleetRepo>>(apiPath`/projects/${slug}/fleet/repos`, {
        query: { size: String(FLEET_LIST_SIZE) },
      })
      if (generation !== requestGeneration || slug !== projectSlug()) return
      const rows = new Map(page.records.map((repo) => [repo.id, repo]))
      for (const [id, repo] of createdRepos) rows.set(id, repo)
      repos.value = [...rows.values()]
      hasMore.value = page.hasNext
    } catch (error: unknown) {
      if (generation !== requestGeneration || slug !== projectSlug()) return
      loadFailed.value = true
      throw error
    } finally {
      if (generation === requestGeneration && slug === projectSlug()) pending.value = false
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

  return { repos, hasMore, loadFailed, pending, load, append }
}
