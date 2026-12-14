<script setup lang="ts">
import { computed, ref } from 'vue'
import { revealInvisible } from '~/lib/reveal-invisible'
import { extractApiError } from '~/composables/useApi'
import { useApprovalRequests } from '~/composables/useApprovalRequests'
import { countdownText, secondsLeft } from '~/lib/fleet-approvals'
import type { PendingActionDto } from '~/lib/thread-types'

/**
 * Fleet S5b §2aw-D11 (US-005): one pending assistant action of a thread, with the decision only its requester may take
 * (2a-R2). The card is read by everyone who can open the thread; `canDecide` is the thread page's `isCreator`.
 *
 * The preview and the title ride runner/agent text, so they render through `{{ }}` interpolation only (B4-D1).
 * The approvals are the ones of the project the ACTION acts in (`action.projectSlug`), never the page's slug: a
 * WORKSPACE thread's action may act in another project, and the decision has to land on the action's own approval.
 */
const props = defineProps<{
  action: PendingActionDto
  previewOnly?: boolean
  canDecide: boolean
  /** The 1-second clock the thread timeline owns (`useApprovalCountdown`), for the expiry line. */
  now: Date
}>()

const emit = defineEmits<{ decided: [] }>()
const { t } = useI18n()
const toast = useAppToast()
const approvals = useApprovalRequests()

/** A decided card leaves the transcript at once; the thread's live `thread` frame then reloads `pendingActions`. */
const decided = ref(false)
const deciding = ref(false)

/** Only a decision this viewer may take AND an action `propose` has linked to an approval is offered (2a-R2). */
const canDecideNow = computed(() => props.canDecide && props.action.approvalId !== null)
const expired = computed(() => !(Date.parse(props.action.expiresAt) > props.now.getTime()))
const expiresIn = computed(() => {
  const seconds = secondsLeft(props.action.expiresAt, props.now)
  return seconds === null ? null : countdownText(seconds)
})

/** Approves or rejects the action; a failure toasts the API's own message and leaves the card decidable (2aw-D11). */
async function decide(decision: 'approve' | 'reject'): Promise<boolean> {
  if (!canDecideNow.value || deciding.value || decided.value || expired.value
    || !(Date.parse(props.action.expiresAt) > Date.now())) return false
  deciding.value = true
  try {
    await approvals.decide(props.action.id, decision)
    decided.value = true
    emit('decided')
    return true
  } catch (err: unknown) {
    toast.error(extractApiError(err))
    return false
  } finally {
    deciding.value = false
  }
}
defineExpose({
  available: computed(() => canDecideNow.value && !expired.value && !deciding.value && !decided.value),
  approve: () => decide('approve'),
})
</script>

<template>
  <div v-if="!decided" class="rounded-md border border-border bg-card p-3 text-sm" data-testid="thread-action">
    <p class="text-xs text-muted-foreground">{{ props.action.projectSlug }}</p>
    <p class="font-medium" data-testid="thread-action-title">{{ t('fleet.threads.action.title', { tool: revealInvisible(props.action.tool).text }) }}</p>
    <p class="mt-1 whitespace-pre-wrap break-words" data-testid="thread-action-preview">{{ revealInvisible(props.action.preview).text }}</p>
    <p v-if="expired" role="status" class="mt-1 text-status-rejected">{{ t('threadReview.expired') }}</p>
    <p v-else-if="expiresIn !== null" class="mt-1 text-xs text-muted-foreground" data-testid="thread-action-expires">
      {{ t('fleet.threads.action.expiresIn', { time: expiresIn }) }}
    </p>
    <div v-if="canDecideNow && !previewOnly" class="mt-2 flex items-center gap-2">
      <Button size="sm" :disabled="deciding || expired" data-testid="thread-action-approve" @click="decide('approve')">
        {{ t('fleet.threads.action.approve') }}
      </Button>
      <Button variant="outline" size="sm" :disabled="deciding || expired" data-testid="thread-action-reject" @click="decide('reject')">
        {{ t('fleet.threads.action.reject') }}
      </Button>
    </div>
    <p v-else-if="!previewOnly" class="mt-2 text-muted-foreground" data-testid="thread-action-awaiting">{{ t('fleet.threads.action.awaiting') }}</p>
  </div>
</template>
