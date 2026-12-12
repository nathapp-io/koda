import { ref, watch } from 'vue'
import type { Ref } from 'vue'
import { apiPath } from '~/lib/api-path'

export type SetupItemKey = 'repos' | 'agents' | 'runner' | 'model' | 'knowledge'
export interface SetupItem {
  key: SetupItemKey
  done: boolean
}

interface Page<T> { records?: T[]; hasNext?: boolean }
interface MembersPage { total?: number }
interface Runner { enabled?: boolean; online?: boolean }
interface KnowledgeRepo { status?: string }
interface KnowledgeState { enabled?: boolean; repos?: KnowledgeRepo[] }
interface ModelProvidersState { modelAvailable?: boolean }

/** How many runners a setup read asks for at a time (the API's page size), and how many pages it walks. */
const RUNNER_PAGE_SIZE = 100
const RUNNER_PAGE_LIMIT = 20

/** Permission-aware, read-only summary of a project's first-run setup. */
export function useProjectSetupStatus(
  slug: () => string,
  can: (key: string) => boolean,
): { items: Ref<SetupItem[]>; pending: Ref<boolean>; load(): Promise<void> } {
  const { $api } = useApi()
  const items = ref<SetupItem[]>([])
  const pending = ref(false)
  let slugRevision = 0
  let loadGeneration = 0
  watch(slug, () => { slugRevision += 1 }, { flush: 'sync' })

  /**
   * A project can hold more runners than one page, and the eligible one may sit on any page: walk the
   * pages until one has an enabled, online runner or the API says there are no more. The walk is
   * bounded so a broken `hasNext` cannot page forever; a walk that never reaches the end of the list
   * answers `null` — unknown, not "missing" — so the caller leaves the item out instead of telling the
   * viewer a runner is offline when one may sit on the page it did not read.
   */
  async function hasEligibleRunner(projectSlug: string): Promise<boolean | null> {
    for (let current = 1; current <= RUNNER_PAGE_LIMIT; current += 1) {
      // The first page keeps the query the setup read documents; later pages add the page number.
      const query: Record<string, string> = { size: String(RUNNER_PAGE_SIZE) }
      if (current > 1) query.current = String(current)
      const page = await $api.get<Page<Runner>>(apiPath`/projects/${projectSlug}/fleet/runners`, { query })
      // A caller that has moved on gets no further pages; `load` drops this read's answer regardless.
      if (slug() !== projectSlug) return null
      if ((page.records ?? []).some((runner) => runner.enabled === true && runner.online === true)) return true
      if (page.hasNext !== true) return false
    }
    return null
  }

  async function load(): Promise<void> {
    const generation = ++loadGeneration
    const requestedSlug = slug()
    const requestedRevision = slugRevision
    pending.value = true
    try {
      const reads: Promise<SetupItem | null>[] = []

      if (can('fleet.repo.read')) {
        reads.push($api.get<Page<unknown>>(apiPath`/projects/${requestedSlug}/fleet/repos`, {
          query: { size: '100' },
        }).then((response) => ({ key: 'repos' as const, done: (response.records ?? []).length > 0 })).catch(() => null))
      }

      if (can('member.read')) {
        reads.push(Promise.all([
          $api.get<MembersPage>(apiPath`/projects/${requestedSlug}/members`, { query: { principals: 'all', size: '1' } }),
          $api.get<MembersPage>(apiPath`/projects/${requestedSlug}/members`, { query: { size: '1' } }),
        ]).then(([all, users]) => ({ key: 'agents' as const, done: (all.total ?? 0) > (users.total ?? 0) })).catch(() => null))
      }

      if (can('fleet.runner.read')) {
        reads.push(hasEligibleRunner(requestedSlug)
          .then((done) => (done === null ? null : { key: 'runner' as const, done }))
          .catch(() => null))
      }

      if (can('project.credential.read')) {
        reads.push($api.get<ModelProvidersState>(apiPath`/projects/${requestedSlug}/fleet/model-providers`)
          .then((response) => ({ key: 'model' as const, done: response.modelAvailable === true }))
          .catch(() => null))
      }

      if (can('fleet.knowledge.read')) {
        reads.push($api.get<KnowledgeState>(apiPath`/projects/${requestedSlug}/knowledge/repos`).then((response) => {
          const repos = response.repos ?? []
          if (response.enabled !== true || repos.length === 0) return null
          return { key: 'knowledge' as const, done: repos.every((repo) => repo.status !== 'never') }
        }).catch(() => null))
      }

      const results = await Promise.all(reads)
      if (generation !== loadGeneration || slug() !== requestedSlug || slugRevision !== requestedRevision) return
      const byKey = new Map(results.filter((item): item is SetupItem => item !== null).map((item) => [item.key, item]))
      items.value = (['repos', 'agents', 'runner', 'model', 'knowledge'] as const)
        .flatMap((key) => {
          const item = byKey.get(key)
          return item ? [item] : []
        })
    } finally {
      if (generation === loadGeneration) pending.value = false
    }
  }

  return { items, pending, load }
}
