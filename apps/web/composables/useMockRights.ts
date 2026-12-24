/**
 * What the viewer may do with a mock: `mock.comment` to write comments; to send them, approve a version or manage the
 * mock, the key on any thread or its own-row form on a thread the caller created, read as the thread page reads it
 * for its composer. Fails closed while unknown.
 *
 * The same read lists the repositories of the thread's live worktrees, for a caller that says whether the mock is
 * aimed: a manager needs them to aim it, and everyone needs their names once it is.
 */
import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import type { ThreadDto, ThreadWorktreeDto } from '~/lib/thread-types'

export interface MockRights {
  userId: ComputedRef<string | null>
  canComment: ComputedRef<boolean>
  canSend: ComputedRef<boolean>
  canApprove: ComputedRef<boolean>
  canManage: ComputedRef<boolean>
  /** Empty while the thread is not read, or cannot be. */
  liveRepos: ComputedRef<MockTargetRepo[]>
  /** Reads the thread once more, for a list that turned out stale; a failed read keeps the last one. */
  reloadRepos: () => Promise<void>
  /** What the thread has cost and may cost; null while unknown, or when the last read for it failed. */
  cost: ComputedRef<Pick<ThreadDto, 'costUsd' | 'maxCostUsd'> | null>
  readCost: () => Promise<void>
}

/** The repository of a live worktree of the thread. The name is untrusted text. */
export interface MockTargetRepo { repoId: string; name: string }

/** The keys that also come in an own-row form. */
const OWNABLE = ['thread.message.send', 'mock.approve', 'mock.manage'] as const

interface ThreadRead {
  createdById: string
  createdByType?: string
  worktrees?: ThreadWorktreeDto[]
  costUsd?: string
  maxCostUsd?: string
}

export function useMockRights(slug: string, threadId: Ref<string | null>, targeted?: Ref<boolean>): MockRights {
  const { $api } = useApi()
  const auth = useAuth()
  const { permissions } = useProjectPermissions(slug)
  const thread = ref<ThreadRead | null>(null)
  const userId = computed(() => auth.user.value?.id ?? null)

  const ownThread = computed(() => thread.value !== null
    && (thread.value.createdByType ?? 'USER') === 'USER' && thread.value.createdById === userId.value)
  const may = (key: typeof OWNABLE[number]) => computed(() =>
    permissions.value.has(key) || (permissions.value.hasOwn(key) && ownThread.value))

  const canComment = computed(() => permissions.value.has('mock.comment'))
  const ownRowOnly = computed(() =>
    OWNABLE.some(key => !permissions.value.has(key) && permissions.value.hasOwn(key)))

  const reposWanted = computed(() =>
    targeted !== undefined && (targeted.value || permissions.value.has('mock.manage')))

  // Only an own-row holder or a caller that wants the repositories needs the thread; one read serves all of it.
  const threadNeeded = computed(() => ownRowOnly.value || reposWanted.value)
  const readThread = (id: string): Promise<ThreadRead> => $api.get<ThreadRead>(apiPath`/projects/${slug}/threads/${id}`)
  const reloadRepos = async (): Promise<void> => {
    const id = threadId.value
    if (!id) return
    try {
      thread.value = await readThread(id)
    } catch {
      // The last read stays: the refusal that asked for this one is already on screen.
    }
  }
  // Apart from the read itself: a failed cost read must not take the rights of the last good one.
  const costStale = ref(false)
  let costSeq = 0
  const readCost = async (): Promise<void> => {
    const id = threadId.value
    if (!id) return
    const seq = ++costSeq
    try {
      const read = await readThread(id)
      if (seq !== costSeq) return
      thread.value = read
      costStale.value = false
    } catch {
      if (seq === costSeq) costStale.value = true
    }
  }
  const cost = computed(() => {
    const read = thread.value
    if (costStale.value || read?.costUsd === undefined || read.maxCostUsd === undefined) return null
    return { costUsd: read.costUsd, maxCostUsd: read.maxCostUsd }
  })

  watch([threadNeeded, threadId], async ([needed, id]) => {
    if (!needed || !id) return
    try {
      thread.value = await readThread(id)
    } catch {
      thread.value = null
    }
  }, { immediate: true })

  const liveRepos = computed(() => (thread.value?.worktrees ?? [])
    .filter(worktree => !worktree.removedAt)
    .map(worktree => ({ repoId: worktree.repoId, name: worktree.repo ?? worktree.repoId })))

  return {
    userId, canComment, canSend: may('thread.message.send'), canApprove: may('mock.approve'), canManage: may('mock.manage'),
    liveRepos, reloadRepos, cost, readCost,
  }
}
