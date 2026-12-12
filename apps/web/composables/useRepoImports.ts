import { ref, watch } from 'vue'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { RepoImport } from '~/lib/fleet-types'

export type RepoImportBody = Partial<Pick<RepoImport, 'syncMode' | 'pollingIntervalMs' | 'allowedAuthors'>>

/** Project-scoped issue import records, keyed by the repository id they belong to. */
export function useRepoImports(projectSlug: () => string) {
  const { $api } = useApi()
  const imports = ref<Record<string, RepoImport>>({})
  let generation = 0
  let projectGeneration = 0

  watch(projectSlug, () => {
    generation += 1
    projectGeneration += 1
    imports.value = {}
  }, { immediate: true, flush: 'sync' })

  async function load(): Promise<void> {
    const slug = projectSlug()
    const request = ++generation
    const records = await $api.get<RepoImport[]>(apiPath`/projects/${slug}/vcs/repo-imports`)
    if (request === generation && slug === projectSlug()) imports.value = Object.fromEntries(records.map((record) => [record.fleetRepoId, record]))
  }

  function store(result: RepoImport, permissionKey: string, slug: string, scopeGeneration: number): RepoImport {
    if (
      pendingApproval(result, permissionKey) ||
      slug !== projectSlug() ||
      scopeGeneration !== projectGeneration
    ) return result
    imports.value = { ...imports.value, [result.fleetRepoId]: result }
    return result
  }

  async function create(repoId: string, body: RepoImportBody): Promise<RepoImport> {
    const slug = projectSlug()
    const scopeGeneration = projectGeneration
    const result = await $api.post<RepoImport>(apiPath`/projects/${slug}/vcs/repo-imports/${repoId}`, body)
    return store(result, 'vcs.connection.create', slug, scopeGeneration)
  }

  async function update(repoId: string, body: RepoImportBody): Promise<RepoImport> {
    const slug = projectSlug()
    const scopeGeneration = projectGeneration
    const result = await $api.patch<RepoImport>(apiPath`/projects/${slug}/vcs/repo-imports/${repoId}`, body)
    return store(result, 'vcs.connection.update', slug, scopeGeneration)
  }

  async function sync(repoId: string): Promise<unknown> {
    return $api.post<unknown>(apiPath`/projects/${projectSlug()}/vcs/repo-imports/${repoId}/sync`)
  }

  return { imports, load, create, update, sync }
}
