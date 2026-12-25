/** Every fleet repo of a project, as `{ id, label }` choices; a shared `owner/name` is told apart by host. */
import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { repoChoices } from '~/lib/fleet-repo-choices'
import type { RepoChoiceInput } from '~/lib/fleet-repo-choices'

export function useProjectRepoChoices(slug: string) {
  const { $api } = useApi()
  const repos = ref<Array<{ id: string; label: string }>>([])

  async function load(): Promise<void> {
    const all: RepoChoiceInput[] = []
    let page = 1
    let hasNext = true
    while (hasNext) {
      const result = await $api.get<{ records?: RepoChoiceInput[]; hasNext?: boolean }>(apiPath`/projects/${slug}/fleet/repos`, {
        query: { size: '100', ...(page > 1 ? { current: String(page) } : {}) },
      })
      all.push(...(result.records ?? []))
      hasNext = result.hasNext === true
      page += 1
    }
    repos.value = repoChoices(all).map(({ value, label }) => ({ id: value, label }))
  }

  return { repos, load }
}
