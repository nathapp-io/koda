import { ref, watch } from 'vue'
import type { Ref } from 'vue'
import { apiPath } from '~/lib/api-path'

export type SetupItemKey = 'repos' | 'agents' | 'runner' | 'knowledge'
export interface SetupItem {
  key: SetupItemKey
  done: boolean
}

interface Page<T> { records?: T[] }
interface MembersPage { total?: number }
interface Runner { enabled?: boolean; online?: boolean }
interface KnowledgeRepo { status?: string }
interface KnowledgeState { enabled?: boolean; repos?: KnowledgeRepo[] }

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
        reads.push($api.get<Page<Runner>>(apiPath`/projects/${requestedSlug}/fleet/runners`, {
          query: { size: '100' },
        }).then((response) => ({
          key: 'runner' as const,
          done: (response.records ?? []).some((runner) => runner.enabled === true && runner.online === true),
        })).catch(() => null))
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
      items.value = (['repos', 'agents', 'runner', 'knowledge'] as const)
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
