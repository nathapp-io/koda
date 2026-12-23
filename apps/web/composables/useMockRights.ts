/**
 * What the viewer may do with a mock: `mock.comment` to write comments; to send them, approve a version or manage the
 * mock, the key on any thread or its own-row form on a thread the caller created, read as the thread page reads it
 * for its composer. Fails closed while unknown.
 */
import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { apiPath } from '~/lib/api-path'

export interface MockRights {
  userId: ComputedRef<string | null>
  canComment: ComputedRef<boolean>
  canSend: ComputedRef<boolean>
  canApprove: ComputedRef<boolean>
  canManage: ComputedRef<boolean>
}

/** The keys that also come in an own-row form. */
const OWNABLE = ['thread.message.send', 'mock.approve', 'mock.manage'] as const

interface Creator { createdById: string; createdByType?: string }

export function useMockRights(slug: string, threadId: Ref<string | null>): MockRights {
  const { $api } = useApi()
  const auth = useAuth()
  const { permissions } = useProjectPermissions(slug)
  const creator = ref<Creator | null>(null)
  const userId = computed(() => auth.user.value?.id ?? null)

  const ownThread = computed(() => creator.value !== null
    && (creator.value.createdByType ?? 'USER') === 'USER' && creator.value.createdById === userId.value)
  const may = (key: typeof OWNABLE[number]) => computed(() =>
    permissions.value.has(key) || (permissions.value.hasOwn(key) && ownThread.value))

  const canComment = computed(() => permissions.value.has('mock.comment'))
  const ownRowOnly = computed(() =>
    OWNABLE.some(key => !permissions.value.has(key) && permissions.value.hasOwn(key)))

  // Only an own-row holder needs to know who made the thread; one read serves every key.
  watch([ownRowOnly, threadId], async ([needed, id]) => {
    if (!needed || !id) return
    try {
      creator.value = await $api.get<Creator>(apiPath`/projects/${slug}/threads/${id}`)
    } catch {
      creator.value = null
    }
  }, { immediate: true })

  return {
    userId, canComment, canSend: may('thread.message.send'), canApprove: may('mock.approve'), canManage: may('mock.manage'),
  }
}
