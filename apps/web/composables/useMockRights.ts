/**
 * What the viewer may do with a mock's comments, read as the thread page reads it for its composer: `mock.comment`
 * to write, and to send, `thread.message.send` on any thread or on the caller's own. Fails closed while unknown.
 */
import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { apiPath } from '~/lib/api-path'

export interface MockRights {
  userId: ComputedRef<string | null>
  canComment: ComputedRef<boolean>
  canSend: ComputedRef<boolean>
}

export function useMockRights(slug: string, threadId: Ref<string | null>): MockRights {
  const { $api } = useApi()
  const auth = useAuth()
  const { permissions } = useProjectPermissions(slug)
  const creatorId = ref<string | null>(null)
  const userId = computed(() => auth.user.value?.id ?? null)

  const canComment = computed(() => permissions.value.has('mock.comment'))
  const ownRowOnly = computed(() =>
    !permissions.value.has('thread.message.send') && permissions.value.hasOwn('thread.message.send'))
  const canSend = computed(() => permissions.value.has('thread.message.send')
    || (ownRowOnly.value && creatorId.value !== null && creatorId.value === userId.value))

  // Only an own-row holder needs to know who made the thread.
  watch([ownRowOnly, threadId], async ([needed, id]) => {
    if (!needed || !id) return
    try {
      const thread = await $api.get<{ createdById: string }>(apiPath`/projects/${slug}/threads/${id}`)
      creatorId.value = thread.createdById
    } catch {
      creatorId.value = null
    }
  }, { immediate: true })

  return { userId, canComment, canSend }
}
