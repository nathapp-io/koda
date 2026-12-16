<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import { withDeadline } from '~/lib/with-deadline'
import { extractApiError } from '~/composables/useApi'
import { revealInvisible } from '~/lib/reveal-invisible'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type { ThreadApprovalDecision, ThreadApprovalDelivery, ThreadPendingApprovalDto, ThreadWebTrust } from '~/lib/thread-types'

/**
 * thread-agents-modes US-012: one answerable session approval of a thread (US-007 keeps the list, US-008 the route).
 *
 * Every field is runner/agent text — the tool name, its summary, the command, the reason the runner gives, and the
 * detail of a refused decision — so all of it renders through `{{ }}` interpolation only (B4-D1). The decision goes
 * through the shared thread controller, which builds the endpoint for the thread's own scope:
 * `/projects/<slug>/threads/<id>/approvals/<requestId>` for a PROJECT or REPO thread, `/threads/<id>/approvals/<requestId>`
 * for a WORKSPACE one.
 *
 * Approve sends `allow` and Deny sends `deny` (US-008). The page decides who may press them (`ThreadDto`'s creator with
 * the own-row `thread.answer`, or any-row holder — branch fix B4); anyone else sees the request and the awaiting line. The
 * API still enforces `thread.answer` and the live session's requester, and its message is shown on the card so the person
 * can see why the decision did not land.
 *
 * Branch fix B3: a `200` means the decision was QUEUED to the runner, not applied. The card therefore never hides itself
 * while the request is still in `pendingApprovals`; it says the decision is queued until the runner's own acknowledgement
 * arrives on the thread (`approval.delivery`, B3 review round 2). A rejected acknowledgement clears the queued mark, is
 * worded on the card, and re-enables both decisions so the request can be decided again; an `ok` one keeps the card
 * waiting for the session to resolve the request. `supersededDelivery` is what keeps a resend honest: the outcome the
 * card already held when an accepted attempt started belongs to the previous attempt, so it is not shown as this one's.
 * A refused send preserves that rejection and clears the queued mark because no new command was accepted.
 */
const props = defineProps<{
  approval: ThreadPendingApprovalDto
  previewOnly?: boolean
  now?: Date
  canDecide: boolean
  decide: (requestId: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust) => Promise<ThreadActionResult>
}>()
const emit = defineEmits<{ queued: [value: boolean], held: [value: boolean] }>()
const { t } = useI18n()

const toolText = computed(() => revealInvisible(props.approval.tool))
const summaryText = computed(() => revealInvisible(props.approval.summary))
const commandText = computed(() => props.approval.command ? revealInvisible(props.approval.command) : null)
const reasonText = computed(() => props.approval.reason ? revealInvisible(props.approval.reason) : null)
const invisibleCount = computed(() => toolText.value.count + summaryText.value.count +
  (commandText.value?.count ?? 0) + (reasonText.value?.count ?? 0))

/** Identifies one acknowledgement, so a reloaded copy of the same outcome is not mistaken for a new one. */
function deliveryKeyOf(delivery: ThreadApprovalDelivery | undefined): string {
  return delivery === undefined ? '' : `${delivery.decision}|${delivery.result}|${delivery.detail ?? ''}|${delivery.at}`
}

/** Every review field is agent text: shown through `revealInvisible` and `{{ }}` only, never as markup. */
const reviewRows = computed(() => (props.approval.webReview?.reads ?? []).map(read => ({
  seq: read.seq, title: revealInvisible(read.title), url: revealInvisible(read.url),
})))
const reviewInvisible = computed(() => reviewRows.value.reduce((sum, row) => sum + row.title.count + row.url.count, 0))
/** Identifies the request and its whole review, so a stored grant or open confirmation never outlives a change. */
const reviewKey = computed(() => JSON.stringify([props.approval.requestId, props.approval.webReview ?? null]))

const busy = ref(false)
const refreshFailed = ref(false)
const expired = computed(() => !(Date.parse(props.approval.expiresAt) > (props.now?.getTime() ?? Date.now())))
watch(() => props.approval, () => { refreshFailed.value = false })
/** The API accepted a decision for this request; it stays true until the page drops the request or the runner refuses. */
const sent = ref(false)
/** The acknowledgement held when the last accepted attempt started: an identical one is not that attempt's. */
const supersededDelivery = ref('')
/** The decision to resend, so a dropped or rejected acknowledgement can be sent again by hand. */
const lastDecision = ref<ThreadApprovalDecision | null>(null)
/** The grant the last attempt carried, with the card state it was made for; Retry resends it only while unchanged. */
const lastGrant = ref<{ grant: ThreadWebTrust, key: string } | null>(null)
/** The review key a Trust click on an incomplete review is waiting to confirm; null when no confirmation is open. */
const confirmingKey = ref<string | null>(null)
/** The held policy request id when a 202 answered instead of queueing. */
const pendingId = ref('')
const held = computed(() => !!pendingId.value)
watch(held, value => emit('held', value))

// A cancelled or rejected policy never produces a runner acknowledgement. Check local
// decisions immediately, and poll for decisions made by another user or browser.
const inbox = useApprovalInbox()
watch([pendingId, inbox.approvalRequestsVersion, expired], ([id, , timedOut], _, onCleanup) => {
  if (!id || timedOut) return
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
  })
  async function checkPolicy() {
    try {
      const { status } = await withDeadline(inbox.get(id), 15_000)
      if (stopped || id !== pendingId.value) return
      if (['cancelled', 'rejected', 'expired', 'failed'].includes(status)) {
        pendingId.value = ''
        return
      }
      // Execution queues the answer just like a direct 200 response.
      if (status === 'executed') {
        supersededDelivery.value = deliveryKeyOf(props.approval.delivery)
        sent.value = true
        pendingId.value = ''
        return
      }
    } catch {
      // An unavailable status is not permission to submit another answer.
    }
    if (!stopped) timer = setTimeout(checkPolicy, 10_000)
  }
  void checkPolicy()
})
watch(() => [props.approval.requestId, deliveryKeyOf(props.approval.delivery)].join(':'), () => {
  pendingId.value = ''
})
watch(reviewKey, (key) => {
  if (confirmingKey.value !== null && confirmingKey.value !== key) confirmingKey.value = null
})
/** The API's own refusal of the last send (the immediate 4xx), shown next to the runner's, never merged with it. */
const errorText = ref('')

/** The runner's rejection of the last attempt, or null when there is none to show. */
const rejection = computed<ThreadApprovalDelivery | null>(() => {
  const delivery = props.approval.delivery
  if (delivery === undefined || delivery.result !== 'rejected') return null
  return deliveryKeyOf(delivery) === supersededDelivery.value ? null : delivery
})

/** Queued: the API took the decision and the runner has not refused it. */
const queued = computed(() => props.approval.delivery?.result === 'ok' || (sent.value && rejection.value === null))

/** The rejection in words; the runner's detail is its own text, so it is interpolated, never rendered as markup. */
const rejectionText = computed(() => {
  const refused = rejection.value
  if (refused === null) return ''
  return refused.detail === null
    ? t('fleet.threads.approval.rejectedNoDetail')
    : t('fleet.threads.approval.rejected', { detail: refused.detail })
})

async function send(decision: ThreadApprovalDecision): Promise<void> {
  await submit(decision)
}

async function submit(decision: ThreadApprovalDecision, grant?: ThreadWebTrust): Promise<boolean> {
  if (held.value || busy.value || !props.canDecide || refreshFailed.value || expired.value
    || !(Date.parse(props.approval.expiresAt) > Date.now())) return false
  busy.value = true
  sent.value = false
  errorText.value = ''
  lastDecision.value = decision
  lastGrant.value = grant === undefined ? null : { grant, key: reviewKey.value }
  confirmingKey.value = null
  const previousDelivery = deliveryKeyOf(props.approval.delivery)
  try {
    const result = grant === undefined
      ? await props.decide(props.approval.requestId, decision)
      : await props.decide(props.approval.requestId, decision, grant)
    if (result.ok) {
      sent.value = true
      refreshFailed.value = !!result.refreshFailed
      supersededDelivery.value = previousDelivery
    } else if (result.pendingApproval !== undefined) pendingId.value = result.pendingApproval
    else errorText.value = extractApiError(result.error)
    return result.ok && !result.refreshFailed
  } catch (error) {
    errorText.value = extractApiError(error)
    return false
  } finally {
    busy.value = false
  }
}

/** Send the last decision again, for a request the session has not resolved. */
function resend(): void {
  if (lastDecision.value === null || !retryable.value) return
  void submit(lastDecision.value, lastGrant.value?.grant)
}

/** A grant is resent only for the exact request and review it was made for. */
const retryable = computed(() => lastGrant.value === null || lastGrant.value.key === reviewKey.value)

const trustAvailable = computed(() => {
  const review = props.approval.webReview
  return review !== undefined && props.canDecide && !props.previewOnly && !expired.value && !busy.value
    && !held.value && !queued.value && !refreshFailed.value && props.approval.delivery === undefined
})
function trust(): void {
  const review = props.approval.webReview
  if (review === undefined || !trustAvailable.value) return
  if (review.incomplete) {
    confirmingKey.value = reviewKey.value
    return
  }
  void submit('allow', { grant: 'until-next-read', throughReadCount: review.readCount })
}
function confirmTrust(): void {
  const review = props.approval.webReview
  const opened = confirmingKey.value
  if (review === undefined || opened === null || busy.value) return
  confirmingKey.value = null
  if (opened !== reviewKey.value || !trustAvailable.value) return
  void submit('allow', { grant: 'until-next-read', throughReadCount: review.readCount, confirmOmitted: true })
}
function cancelTrust(): void { confirmingKey.value = null }
watch(queued, value => emit('queued', value), { immediate: true })
defineExpose({
  available: computed(() => props.canDecide && !expired.value && !busy.value && !queued.value && !held.value && !refreshFailed.value),
  approve: () => submit('allow'),
})
</script>

<template>
  <div class="rounded-md border border-border bg-card p-3 text-sm" data-testid="thread-approval">
    <div class="flex flex-wrap items-center gap-2">
      <p class="font-medium whitespace-pre-wrap break-words" data-testid="thread-approval-tool">{{ toolText.text }}</p>
      <Badge v-if="props.approval.unsandboxed" variant="outline" data-testid="thread-approval-unsandboxed">
        {{ t('fleet.threads.approval.unsandboxed') }}
      </Badge>
      <Badge v-if="props.approval.webExposure" variant="outline" data-testid="thread-approval-web-exposure">
        {{ t('fleet.threads.approval.webExposure') }}
      </Badge>
    </div>
    <p class="mt-1 whitespace-pre-wrap break-words" data-testid="thread-approval-summary">{{ summaryText.text }}</p>
    <p v-if="props.approval.command" class="mt-1 text-xs text-muted-foreground" data-testid="thread-approval-command">
      <span class="font-medium">{{ t('fleet.threads.approval.command') }}</span>
      <span class="ml-1 whitespace-pre-wrap break-words">{{ commandText?.text }}</span>
    </p>
    <p v-if="props.approval.reason" class="mt-1 text-xs text-muted-foreground" data-testid="thread-approval-reason">
      <span class="font-medium">{{ t('fleet.threads.approval.reason') }}</span>
      <span class="ml-1 whitespace-pre-wrap break-words">{{ reasonText?.text }}</span>
    </p>
    <p v-if="invisibleCount > 0" class="mt-1 text-xs text-status-rejected" data-testid="thread-approval-invisible">
      {{ t('fleet.threads.approval.invisible', { count: invisibleCount }) }}
    </p>
    <div v-if="props.approval.webReview" class="mt-2 rounded-md border border-border p-2 text-xs" data-testid="thread-approval-review">
      <p class="font-medium" data-testid="thread-approval-review-count">{{ t('fleet.threads.approval.reviewCount', { count: props.approval.webReview.readCount }) }}</p>
      <p class="text-muted-foreground" data-testid="thread-approval-review-shown">{{ t('fleet.threads.approval.reviewShown', { count: reviewRows.length }) }}</p>
      <ol class="mt-1 space-y-1">
        <li v-for="(row, index) in reviewRows" :key="index" data-testid="thread-approval-review-entry">
          <span class="whitespace-pre-wrap break-words" data-testid="thread-approval-review-title">{{ row.title.text }}</span>
          <span class="ml-1 whitespace-pre-wrap break-all text-muted-foreground" data-testid="thread-approval-review-url">{{ row.url.text }}</span>
        </li>
      </ol>
      <p v-if="reviewInvisible > 0" class="mt-1 text-status-rejected" data-testid="thread-approval-review-invisible">
        {{ t('fleet.threads.approval.invisible', { count: reviewInvisible }) }}
      </p>
      <p v-if="trustAvailable" class="mt-1 text-muted-foreground" data-testid="thread-approval-trust-explain">
        {{ t('fleet.threads.approval.trustExplain', { count: props.approval.webReview.readCount }) }}
      </p>
    </div>
    <div v-if="props.canDecide && !previewOnly" class="mt-2 flex flex-wrap items-center gap-2">
      <Button size="sm" :disabled="busy || queued || held || expired || refreshFailed" data-testid="thread-approval-approve" @click="send('allow')">
        {{ t('fleet.threads.approval.approve') }}
      </Button>
      <Button v-if="props.approval.webReview" variant="secondary" size="sm" :disabled="!trustAvailable" data-testid="thread-approval-trust" @click="trust()">
        {{ t('fleet.threads.approval.trust') }}
      </Button>
      <Button variant="outline" size="sm" :disabled="busy || queued || held || expired || refreshFailed" data-testid="thread-approval-deny" @click="send('deny')">
        {{ t('fleet.threads.approval.deny') }}
      </Button>
      <Button v-if="(queued || rejection) && lastDecision" variant="ghost" size="sm" :disabled="busy || held || expired || refreshFailed || !retryable" data-testid="thread-approval-retry" @click="resend()">
        {{ t('fleet.threads.approval.retry') }}
      </Button>
    </div>
    <p v-else-if="!previewOnly" class="mt-2 text-muted-foreground" data-testid="thread-approval-awaiting">{{ t('fleet.threads.approval.awaiting') }}</p>
    <div v-if="confirmingKey !== null && props.approval.webReview && trustAvailable" role="alertdialog" class="mt-2 space-y-2 rounded-md border border-border p-2" data-testid="thread-approval-trust-confirmation">
      <p data-testid="thread-approval-trust-warning">{{ t('fleet.threads.approval.omittedWarning', { count: props.approval.webReview.readCount }) }}</p>
      <div class="flex gap-2">
        <Button size="sm" :disabled="busy" data-testid="thread-approval-trust-confirm" @click="confirmTrust()">{{ t('fleet.threads.approval.confirm') }}</Button>
        <Button variant="outline" size="sm" :disabled="busy" data-testid="thread-approval-trust-cancel" @click="cancelTrust()">{{ t('fleet.threads.approval.cancel') }}</Button>
      </div>
    </div>
    <p v-if="expired" role="status" class="mt-1 text-status-rejected">{{ t('threadReview.expired') }}</p>
    <p v-if="refreshFailed" role="alert" class="mt-1 text-status-rejected">{{ t('threadReview.refreshFailed') }}</p>
    <p v-else-if="queued" class="mt-1 text-xs text-muted-foreground" data-testid="thread-approval-queued">{{ t('fleet.threads.approval.queued') }}</p>
    <p v-if="rejectionText" class="mt-1 text-xs text-status-rejected" role="alert" data-testid="thread-approval-rejected">{{ rejectionText }}</p>
    <p v-if="pendingId" class="mt-1 text-xs text-muted-foreground" role="status" data-testid="thread-approval-policy-pending">{{ t('fleet.threads.approval.policyPending', { id: pendingId }) }}</p>
    <p v-if="errorText" class="mt-1 text-xs text-status-rejected" role="alert" data-testid="thread-approval-error">{{ errorText }}</p>
  </div>
</template>
