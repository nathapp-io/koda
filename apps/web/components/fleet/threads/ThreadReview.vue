<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useApprovalCountdown } from '~/composables/useApprovalCountdown'
import { extractApiError } from '~/composables/useApi'
import {
  ensureReviewJob, ensureReviewRequest, readReviewJob, readReviewRequest,
} from '~/composables/useThreadReviewState'
import { useThreadReviewCoordinator } from '~/composables/useThreadReviewCoordinator'
import type { ThreadReviewCoordinator } from '~/composables/useThreadReviewCoordinator'
import { revealInvisible } from '~/lib/reveal-invisible'
import type { ThreadActionResult } from '~/lib/thread-controller'
import { approvalQueued, reviewRowEligible, reviewRows, reviewSnapshotEntry } from '~/lib/thread-review'
import type { ReviewRow, ThreadReviewJobState, ThreadReviewRequestState } from '~/lib/thread-review'
import type { PendingActionDto, ThreadApprovalDecision, ThreadPendingApprovalDto, ThreadWebTrust } from '~/lib/thread-types'

const props = defineProps<{
  actions: PendingActionDto[]
  approvals: ThreadPendingApprovalDto[]
  isCreator: boolean
  canAnswer: boolean
  decide: (id: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust) => Promise<ThreadActionResult>
  /**
   * Whole-branch review B3/B13: the page-owned coordinator/state. Without one (the workspace page, component tests)
   * the review creates its own, which is disposed with the review's own scope.
   */
  coordinator?: ThreadReviewCoordinator
  /** Active job id when this review has no page coordinator; keys the shared state. */
  jobKey?: string
}>()
const { t } = useI18n()
const { now } = useApprovalCountdown()
const localToast = props.coordinator === undefined && typeof useAppToast === 'function' ? useAppToast() : null
// Without a page coordinator the review owns its state and reports an action failure through the toast.
const coordinator = props.coordinator ?? useThreadReviewCoordinator({
  activeJobKey: () => props.jobKey ?? '',
  actions: () => props.actions,
  approvals: () => props.approvals,
  isCreator: () => props.isCreator,
  canAnswer: () => props.canAnswer,
  decideApproval: props.decide,
  onActionError: error => localToast?.error(extractApiError(error)),
})
const state = coordinator.state
const jobKey = computed(() => coordinator.activeJobKey())
const panel = ref<HTMLElement | null>(null)
const heading = ref<HTMLElement | null>(null)

function job(): ThreadReviewJobState {
  return ensureReviewJob(state, jobKey.value)
}
function rowState(rowKey: string): ThreadReviewRequestState {
  return ensureReviewRequest(state, jobKey.value, rowKey)
}
function readRow(rowKey: string): ReturnType<typeof readReviewRequest> {
  return readReviewRequest(state, jobKey.value, rowKey)
}

// Make sure every live row has a persistent state record before render reads it.
watch([jobKey, () => props.actions, () => props.approvals], ([key, actions, approvals]) => {
  ensureReviewJob(state, key)
  for (const row of reviewRows(actions, approvals, { isCreator: props.isCreator, canAnswer: props.canAnswer })) {
    ensureReviewRequest(state, key, row.key)
  }
}, { immediate: true, flush: 'sync' })

const selected = computed({
  get: () => readReviewJob(state, jobKey.value).selected,
  set: (value: string) => { ensureReviewJob(state, jobKey.value).selected = value },
})
const confirmation = computed<string[] | null>({
  get: () => readReviewJob(state, jobKey.value).confirmation,
  set: (value) => { ensureReviewJob(state, jobKey.value).confirmation = value },
})
const sending = computed(() => readReviewJob(state, jobKey.value).sending)
const failed = computed(() => readReviewJob(state, jobKey.value).failed)

const requests = computed(() => reviewRows(props.actions, props.approvals, {
  isCreator: props.isCreator,
  canAnswer: props.canAnswer,
  isCompleted: key => readRow(key).completed,
}))
const rejected = computed(() => requests.value.filter(row => row.kind === 'runner'
  && row.item.delivery?.result === 'rejected' && !isQueued(row)))
/** One row of the review: a thread action, or a runner's own pending approval. */
type RequestRow = ReviewRow
const current = computed(() => Math.max(0, requests.value.findIndex(row => row.key === selected.value)))
const eligible = computed(() => requests.value.filter(row =>
  reviewRowEligible(row, readRow(row.key), now.value.getTime()),
))
// Only one-time requests are supplied here. Standing flow pre-approval is a separate setting.
const snapshot = computed(() => eligible.value.map(row => reviewSnapshotEntry(row)))
const valid = computed(() => confirmation.value?.length === snapshot.value.length
  && snapshot.value.every((item, index) => item === confirmation.value?.[index]))
watch(requests, rows => {
  const currentJob = job()
  if (!rows.some(row => row.key === currentJob.selected)) currentJob.selected = rows[0]?.key ?? ''
}, { immediate: true })

/** Whether a runner row is already queued (API accepted its decision, runner has not refused it). */
function isQueued(row: RequestRow): boolean {
  return row.kind === 'runner' && approvalQueued(row.item, readRow(row.key))
}

function markQueued(key: string, value: boolean) {
  if (!value) return
  const currentJob = job()
  if (!currentJob.sending && currentJob.selected === key) currentJob.selected = eligible.value[0]?.key ?? key
}

function finish(key: string) {
  const currentJob = job()
  // `requests` already hides the completed row: rebuild the order without that filter so the next selection
  // lands where the decided request was, as it did when the row was only hidden after computing its index.
  const all = reviewRows(props.actions, props.approvals, { isCreator: props.isCreator, canAnswer: props.canAnswer })
  const rows = all.filter(row => row.key === key || !readRow(row.key).completed)
  const index = rows.findIndex(row => row.key === key)
  rowState(key).completed = true
  const remaining = rows.filter(row => row.key !== key)
  currentJob.selected = remaining[index]?.key ?? remaining[0]?.key ?? ''
}

/**
 * US-006: which request a reader is on. Every card stays mounted inside a hidden wrapper, so the parent says
 * explicitly whether a card is active: the selected one during a normal review, and — once a bulk confirmation
 * is open — every eligible card the confirmation shows, each inspectable on its own.
 */
function isActive(row: RequestRow, index: number): boolean {
  return confirmation.value !== null ? eligible.value.includes(row) : index === current.value
}

async function beginReview() {
  const currentJob = job()
  currentJob.confirmation = snapshot.value.slice()
  currentJob.failed = false
  await nextTick()
  heading.value?.focus?.()
}

async function cancelReview() {
  job().confirmation = null
  await nextTick()
  const target = panel.value?.querySelector?.<HTMLElement>('[data-review-trigger]') ?? panel.value
  target?.focus?.()
}

async function approveAll() {
  const currentJob = job()
  if (!valid.value || currentJob.sending || currentJob.confirmation === null) return
  // Branch fix B13: the page-owned coordinator checks every frozen request against the live thread, active job,
  // permissions and delivery state before sending, and cancels when the owning page is disposed.
  await coordinator.runBatch(jobKey.value, currentJob.confirmation.slice())
}
</script>

<template>
  <section v-if="requests.length" id="thread-review" ref="panel" tabindex="-1" class="min-w-0 scroll-mt-20 rounded-xl border border-border bg-card text-sm" data-testid="thread-approvals">
    <div class="flex flex-wrap items-center gap-2 border-b border-border bg-muted/30 p-3">
      <strong aria-live="polite">{{ t('threadReview.position', { index: current + 1, count: requests.length }) }}</strong>
      <div v-if="requests.length > 1 && !confirmation" class="ml-auto flex gap-2">
        <Button size="sm" variant="outline" :disabled="current === 0" data-testid="review-prev" @click="selected = requests[current - 1]?.key ?? selected">{{ t('threadReview.prev') }}</Button>
        <Button size="sm" variant="outline" :disabled="current === requests.length - 1" data-testid="review-next" @click="selected = requests[current + 1]?.key ?? selected">{{ t('threadReview.next') }}</Button>
      </div>
    </div>
    <div v-if="rejected.length" role="alert" data-testid="review-rejections" class="p-3 text-status-rejected">
      {{ t('threadReview.rejected', { count: rejected.length }) }}
      <button v-for="row in rejected" :key="row.key" type="button" class="ml-2 underline [overflow-wrap:anywhere]" :disabled="sending" @click="confirmation = null; selected = row.key">
        {{ revealInvisible(row.title).text }} · {{ requests.indexOf(row) + 1 }}
      </button>
    </div>
    <p v-if="failed" role="alert" class="p-3 text-status-rejected">{{ t('threadReview.failed') }}</p>
    <div v-if="!confirmation && requests.length > 1" class="max-h-52 divide-y divide-border overflow-y-auto">
      <button v-for="(row, index) in requests" :key="row.key" type="button" class="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left hover:bg-muted" :class="{ 'bg-primary/10 font-semibold': current === index }" :aria-current="current === index" @click="selected = row.key">
        <span>{{ index + 1 }}</span>
        <span class="shrink-0 text-muted-foreground">{{ t(row.kind === 'action' ? 'threadReview.action' : 'threadReview.runner') }}</span>
        <span v-if="isQueued(row)">{{ t('threadReview.queued') }}</span>
        <span class="min-w-0 truncate">{{ revealInvisible(row.title).text }} · {{ revealInvisible(row.kind === 'action' ? row.item.preview : row.item.summary).text }}</span>
      </button>
    </div>
    <h3 v-if="confirmation" ref="heading" tabindex="-1" class="scroll-mt-20 p-3 font-medium" aria-live="polite">{{ t(sending ? 'threadReview.sending' : valid ? 'threadReview.check' : 'threadReview.changed') }}</h3>
    <div v-for="(row, index) in requests" :key="row.key" :hidden="!isActive(row, index)" class="p-2 [overflow-wrap:anywhere]">
      <FleetThreadsThreadActionCard
        v-if="row.kind === 'action'"
        :action="row.item"
        :now="now"
        :can-decide="isCreator"
        :preview-only="!!confirmation"
        :active="isActive(row, index)"
        :request-state="rowState(row.key)"
        @decided="finish(row.key)"
      />
      <FleetThreadsThreadApprovalCard
        v-else
        :approval="row.item"
        :now="now"
        :can-decide="canAnswer"
        :decide="decide"
        :preview-only="!!confirmation"
        :request-state="rowState(row.key)"
        @queued="value => markQueued(row.key, value)"
      />
    </div>
    <div v-if="confirmation || eligible.length > 1" class="flex flex-wrap justify-end gap-2 border-t border-border p-3">
      <template v-if="confirmation">
        <Button variant="outline" :disabled="sending" data-testid="review-cancel" @click="cancelReview">{{ t('threadReview.cancel') }}</Button>
        <Button :disabled="sending || !valid" data-testid="review-confirm" @click="approveAll">{{ t('threadReview.confirm', { count: confirmation.length }) }}</Button>
      </template>
      <Button v-else variant="outline" data-review-trigger data-testid="review-all" @click="beginReview">{{ t('threadReview.all', { count: eligible.length }) }}</Button>
    </div>
  </section>
</template>
