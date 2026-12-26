/**
 * Every fleet repo of a project, or of the instance: the rows as the API sends them, and as
 * `{ id, label, provider }` choices where a shared `owner/name` is told apart by host.
 */
import { computed, ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { repoChoices } from '~/lib/fleet-repo-choices'
import type { RepoChoiceInput } from '~/lib/fleet-repo-choices'
import type { FleetProvider } from '~/lib/fleet-types'

type ReadRepo = RepoChoiceInput & { provider?: FleetProvider; project?: { slug: string } | null }

export function useProjectRepoChoices(slug: string) {
  return useRepoChoices(apiPath`/projects/${slug}/fleet/repos`)
}

export function useRepoChoices(path: string) {
  const { $api } = useApi()
  const repos = ref<ReadRepo[]>([])
  const choices = computed(() => repoChoices(repos.value).map(({ value, label }, index) => ({
    id: value, label, provider: repos.value[index]?.provider, projectSlug: repos.value[index]?.project?.slug,
  })))

  const pending = ref(false)
  /** The last read failed; `choices` holds what was read before it. */
  const failed = ref(false)

  async function load(): Promise<void> {
    pending.value = true
    failed.value = false
    try {
      await readAll()
    } catch (err: unknown) {
      failed.value = true
      throw err
    } finally {
      pending.value = false
    }
  }

  async function readAll(): Promise<void> {
    const all: ReadRepo[] = []
    let page = 1
    let hasNext = true
    while (hasNext) {
      const result = await $api.get<{ records?: ReadRepo[]; hasNext?: boolean }>(path, {
        query: { size: '100', ...(page > 1 ? { current: String(page) } : {}) },
      })
      all.push(...(result.records ?? []))
      hasNext = result.hasNext === true
      page += 1
    }
    repos.value = all
  }

  return { repos, choices, pending, failed, load }
}
