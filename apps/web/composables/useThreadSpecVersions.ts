import { ref } from 'vue'
import type { Ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import type { ThreadSpecVersionDto, ThreadSpecVersionSummary, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * thread-spec-panel-flow US-009: a worktree's stored spec drafts, as the spec panel reads them.
 *
 * The reads go through the thread's own permission-scoped routes (`GET .../worktrees/:repoId/spec-versions` and
 * `GET .../spec-versions/:version`), never the forge: a thread publish does not push, so the published spec is the
 * stored draft whose `sha256` equals the worktree's `publishedSpecSha256`.
 */

export interface ThreadSpecVersionsHandle {
  /** The newest stored draft, with its text; null before the first answer, while selecting, or when none is stored. */
  latest: Ref<ThreadSpecVersionDto | null>
  /**
   * The stored draft whose `sha256` equals the worktree's `publishedSpecSha256`, with its text — the Changes tab's
   * baseline. Null when the worktree published nothing, or when that draft is no longer stored.
   */
  baseline: Ref<ThreadSpecVersionDto | null>
  loading: Ref<boolean>
  /** The last read failed: the panel says so instead of showing an empty history as if nothing were stored. */
  failed: Ref<boolean>
  /** Loads one worktree's history: the version list, the newest text, and the published baseline's text. */
  select: (worktree: ThreadWorktreeDto) => Promise<void>
}

export function useThreadSpecVersions(slug: string, threadId: string): ThreadSpecVersionsHandle {
  const { $api } = useApi()
  const latest = ref<ThreadSpecVersionDto | null>(null)
  const baseline = ref<ThreadSpecVersionDto | null>(null)
  const loading = ref(false)
  const failed = ref(false)
  /**
   * Which `select` owns the state. The switcher can move while a slow read is still in flight, and the answer that
   * arrives afterwards must not overwrite the worktree the person is looking at now.
   */
  let generation = 0
  let loadedRepoId: string | null = null

  const list = (repoId: string): string =>
    apiPath`/projects/${slug}/threads/${threadId}/worktrees/${repoId}/spec-versions`
  const read = (repoId: string, version: number): Promise<ThreadSpecVersionDto> =>
    $api.get<ThreadSpecVersionDto>(`${list(repoId)}/${version}`)

  async function select(worktree: ThreadWorktreeDto): Promise<void> {
    const mine = ++generation
    loading.value = true
    failed.value = false
    if (loadedRepoId !== worktree.repoId) {
      latest.value = null
      baseline.value = null
    }
    loadedRepoId = worktree.repoId
    try {
      const versions = await $api.get<ThreadSpecVersionSummary[]>(list(worktree.repoId))
      if (mine !== generation) return
      const newest = versions.find(row => row.version === worktree.latestSpecVersion) ?? versions[0] ?? null
      const published = worktree.publishedSpecSha256 ?? null
      const publishedRow = published === null ? null : versions.find(row => row.sha256 === published) ?? null
      const newestText = newest === null ? null : await read(worktree.repoId, newest.version)
      if (mine !== generation) return
      // The published spec may be the newest draft itself (nothing unpublished): one read serves both tabs then.
      const baselineText = publishedRow === null
        ? null
        : publishedRow.version === newest?.version ? newestText : await read(worktree.repoId, publishedRow.version)
      if (mine !== generation) return
      latest.value = newestText
      baseline.value = baselineText
    }
    catch {
      if (mine !== generation) return
      latest.value = null
      baseline.value = null
      failed.value = true
    }
    finally {
      if (mine === generation) loading.value = false
    }
  }

  return { latest, baseline, loading, failed, select }
}
