/**
 * Approving one version of a mock, and withdrawing the approval. Nothing is changed locally: a change is
 * followed by a fresh read, and one held by an approval policy changes nothing until the request is decided.
 */
import { ref, type Ref } from 'vue'
import { apiErrorText } from '~/composables/useApi'
import { pendingApproval } from '~/lib/approval-requests'
import type { MockApi } from '~/lib/mock-api'

export interface MockApproval {
  busy: Ref<boolean>
  /** The request the last held change waits on, for the inbox link. */
  heldRequestId: Ref<string | null>
  /** The message of the last refusal. */
  error: Ref<string | null>
  /** Both resolve true when the change ran; false when it was held, refused, or another one was under way. */
  approve: (version: number) => Promise<boolean>
  /** `version` is the approved one the person was shown; another one approved since is not withdrawn. */
  withdraw: (version: number) => Promise<boolean>
}

export function useMockApproval(api: MockApi, mockId: string, reload: () => unknown): MockApproval {
  const { $api } = useApi()
  const { t } = useI18n()
  const path = api.approval(mockId)
  const busy = ref(false)
  const heldRequestId = ref<string | null>(null)
  const error = ref<string | null>(null)

  const change = async (call: () => Promise<unknown>): Promise<boolean> => {
    // A mock that cannot be approved has no route to ask.
    if (path === null || busy.value) return false
    busy.value = true
    heldRequestId.value = null
    error.value = null
    try {
      const answer = await call()
      if (pendingApproval(answer, 'mock.approve')) {
        heldRequestId.value = answer.id
        return false
      }
      await reload()
      return true
    } catch (refusal) {
      // A refusal can mean the page is out of date: the version expired, the mock was archived, and so on. It is
      // shown after the read, whose changes drop an error already on screen.
      const message = apiErrorText(refusal, t)
      await reload()
      error.value = message
      return false
    } finally {
      busy.value = false
    }
  }

  return {
    busy,
    heldRequestId,
    error,
    approve: version => change(() => $api.put(path as string, { version })),
    withdraw: version => change(() => $api.delete(`${path}?version=${encodeURIComponent(version)}`)),
  }
}
