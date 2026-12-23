/**
 * Approving one version of a mock, and withdrawing the approval. Nothing is changed locally: a change is
 * followed by a fresh read, and one held by an approval policy changes nothing until the request is decided.
 */
import { ref, type Ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'

export interface MockApproval {
  busy: Ref<boolean>
  /** The request the last held change waits on, for the inbox link. */
  heldRequestId: Ref<string | null>
  /** The message of the last refusal. */
  error: Ref<string | null>
  approve: (version: number) => Promise<void>
  withdraw: () => Promise<void>
}

export function useMockApproval(slug: string, mockId: string, reload: () => unknown): MockApproval {
  const { $api } = useApi()
  const path = apiPath`/projects/${slug}/mocks/${mockId}/approval`
  const busy = ref(false)
  const heldRequestId = ref<string | null>(null)
  const error = ref<string | null>(null)

  const change = async (call: () => Promise<unknown>): Promise<void> => {
    if (busy.value) return
    busy.value = true
    heldRequestId.value = null
    error.value = null
    try {
      const answer = await call()
      if (pendingApproval(answer, 'mock.approve')) heldRequestId.value = answer.id
      else await reload()
    } catch (refusal) {
      error.value = extractApiError(refusal)
      // A refusal can mean the page is out of date: the version expired, the mock was archived, and so on.
      await reload()
    } finally {
      busy.value = false
    }
  }

  return {
    busy,
    heldRequestId,
    error,
    approve: version => change(() => $api.put(path, { version })),
    withdraw: () => change(() => $api.delete(path)),
  }
}
