/**
 * flow-retry-step: runs the failed step of a stopped flow again, for the thread's flow strip and the flow page.
 * There is no confirmation: the flow's cap bounds the cost, and the button says what happens.
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetFlows } from '~/composables/useFleetFlows'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { useProjectPermissions } from '~/composables/usePermissions'

/** The failed job of one stop. A retried job can fail again, and `stoppedAt` tells the two stops apart. */
export interface FlowRetryTarget { flowId: string; jobId: string; stoppedAt: string }

/** What the control shows. */
export interface FlowRetryView {
  allowed: boolean
  busy: boolean
  /** A retry of this stop waits for approval. */
  held: boolean
  requestId: string | null
}

export interface FlowRetry {
  allowed: ComputedRef<boolean>
  busy: Ref<boolean>
  held: ComputedRef<boolean>
  requestId: ComputedRef<string | null>
  view: ComputedRef<FlowRetryView>
  retry: () => Promise<void>
}

/** `target` is the retry on offer now, or null; `reload` reads the flow again after the answer. */
export function useFlowRetry(slug: string, target: () => FlowRetryTarget | null, reload: () => Promise<unknown>): FlowRetry {
  const { t } = useI18n()
  const toast = useAppToast()
  const flows = useFleetFlows(slug)
  const requests = useHeldRequests()
  const { permissions } = useProjectPermissions(slug)
  const busy = ref(false)

  const allowed = computed(() => permissions.value.has('fleet.job.requeue'))
  const keyOf = (offer: FlowRetryTarget): string => `fleet.flow.retry:${offer.flowId}`
  const held = computed(() => {
    const offer = target()
    return offer !== null && requests.isHeld(keyOf(offer), requestFingerprint(offer))
  })
  const requestId = computed(() => {
    const offer = target()
    return offer !== null && held.value ? requests.held(keyOf(offer))?.requestId ?? null : null
  })

  async function retry(): Promise<void> {
    const offer = target()
    if (offer === null || !allowed.value || busy.value || held.value) return
    busy.value = true
    try {
      const result = await flows.retry(offer.flowId, offer.jobId, offer.stoppedAt)
      if (result.kind === 'pending') {
        requests.hold(keyOf(offer), { requestId: result.request.id, fingerprint: requestFingerprint(offer) })
        toast.success(t('fleet.flows.retry.pending'))
      } else {
        toast.success(t('fleet.flows.retry.started'))
      }
    } catch (error: unknown) {
      toast.error(extractApiError(error))
    } finally {
      // After a refusal too: it mostly means that what is on screen is out of date.
      await reload().catch(() => undefined)
      busy.value = false
    }
  }

  const view = computed(() => ({ allowed: allowed.value, busy: busy.value, held: held.value, requestId: requestId.value }))
  return { allowed, busy, held, requestId, view, retry }
}
