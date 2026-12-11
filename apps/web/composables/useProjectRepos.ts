import { ref } from 'vue'
import { FLEET_LIST_SIZE } from '~/lib/fleet-types'
import type { FleetPage, FleetRepo } from '~/lib/fleet-types'

/** Project-scoped repo list; deliberately independent of the global admin registry. */
export function useProjectRepos(slug: string) {
  const { $api } = useApi()
  const repos = ref<FleetRepo[]>([])
  const hasMore = ref(false)
  const loadFailed = ref(false)
  const pending = ref(false)

  async function load(): Promise<void> {
    pending.value = true
    loadFailed.value = false
    try {
      const page = await $api.get<FleetPage<FleetRepo>>(`/projects/${encodeURIComponent(slug)}/fleet/repos`, {
        query: { size: String(FLEET_LIST_SIZE) },
      })
      repos.value = [...page.records]
      hasMore.value = page.hasNext
    } catch (error: unknown) {
      loadFailed.value = true
      throw error
    } finally {
      pending.value = false
    }
  }

  function append(repo: FleetRepo): void {
    if (repos.value.some((item) => item.id === repo.id)) return
    repos.value = [...repos.value, repo]
  }

  return { repos, hasMore, loadFailed, pending, load, append }
}
