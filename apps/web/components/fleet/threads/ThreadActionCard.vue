<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { revealInvisible } from '~/lib/reveal-invisible'
import { extractApiError } from '~/composables/useApi'
import { createThreadReviewRequestState, sendActionDecision } from '~/composables/useThreadReviewState'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import { useApprovalRequests } from '~/composables/useApprovalRequests'
import { countdownText, secondsLeft } from '~/lib/fleet-approvals'
import type { ApprovalRequestDetail } from '~/lib/approval-requests'
import type { ThreadReviewRequestState } from '~/lib/thread-review'
import type { PendingActionDto } from '~/lib/thread-types'

/**
 * Fleet S5b §2aw-D11 (US-005): one pending assistant action of a thread, with the decision only its requester may take
 * (2a-R2). The card is read by everyone who can open the thread; `canDecide` is the thread page's `isCreator`.
 *
 * The preview and the title ride runner/agent text, so they render through `{{ }}` interpolation only (B4-D1).
 * The approvals are the ones of the project the ACTION acts in (`action.projectSlug`), never the page's slug: a
 * WORKSPACE thread's action may act in another project, and the decision has to land on the action's own approval.
 *
 * US-006: the same masked preview now has a second, read-only layer — "Review input" reads the action's frozen
 * request through the approval engine (`useApprovalInbox().get`) and hands it to the shared
 * `ApprovalInputPreview`. Inspection never decides: the decision controls stay in this card and the bulk
 * confirmation stays in `ThreadReview`. The read is explicit (never on mount), and every collapse, deactivation
 * or replacement invalidates an answer still in flight, so a late success cannot reopen old detail.
 */
const props = withDefaults(defineProps<{
  action: PendingActionDto
  previewOnly?: boolean
  canDecide: boolean
  /** The 1-second clock the thread timeline owns (`useApprovalCountdown`), for the expiry line. */
  now: Date
  /**
   * Whether this card is the request the reader is on. `ThreadReview` passes it explicitly, because its hidden
   * wrappers leave every card mounted: in a normal review only the selected action is active, while a bulk
   * confirmation shows each eligible card and lets each be inspected. A standalone card (the transcript) is its
   * own active request by default.
   */
  active?: boolean
  /** Whole-branch review B3: shared per-request state; the card creates its own when absent. */
  requestState?: ThreadReviewRequestState
}>(), { active: true })

const emit = defineEmits<{ decided: [] }>()
const { t } = useI18n()
const toast = useAppToast()
const approvals = useApprovalRequests()
const inbox = useApprovalInbox()
const localState = reactive(createThreadReviewRequestState())
const state = props.requestState ?? localState

/** A decided card leaves the transcript at once; the thread's live `thread` frame then reloads `pendingActions`. */
const decided = computed(() => state.completed)
const deciding = computed(() => state.busy)

/** Only a decision this viewer may take AND an action `propose` has linked to an approval is offered (2a-R2). */
const canDecideNow = computed(() => props.canDecide && props.action.approvalId !== null)
const expired = computed(() => !(Date.parse(props.action.expiresAt) > props.now.getTime()))
const expiresIn = computed(() => {
  const seconds = secondsLeft(props.action.expiresAt, props.now)
  return seconds === null ? null : countdownText(seconds)
})

/** Approves or rejects the action; a failure toasts the API's own message and leaves the card decidable (2aw-D11). */
async function decide(decision: 'approve' | 'reject'): Promise<boolean> {
  const ok = await sendActionDecision({
    state,
    action: props.action,
    decision,
    allowed: canDecideNow.value && !expired.value,
    now: props.now.getTime(),
    decide: (id, value) => approvals.decide(id, value),
    onError: (error) => { toast.error(extractApiError(error)) },
  })
  if (ok) emit('decided')
  return ok
}
defineExpose({
  available: computed(() => canDecideNow.value && !expired.value && !deciding.value && !decided.value),
  approve: () => decide('approve'),
})

/**
 * US-006: only an action `propose` linked to an approval has a frozen request to read. A legacy action keeps the
 * masked preview and nothing else.
 */
const linked = computed(() => props.action.approvalId !== null)

/** The frozen input this card has been asked to show, and whether the one read of it is still running. */
const expanded = ref(false)
const detail = ref<ApprovalRequestDetail | null>(null)
const reading = ref(false)
const readFailed = ref(false)
/**
 * The cancellation boundary: every collapse, deactivation, replacement and disposal bumps it, so an answer that
 * lands afterwards is dropped instead of opening old detail or revealing raw input.
 */
let generation = 0
let mounted = true

/** Whether a read that started as `token` may still land: the same card, active, expanded, and still this action. */
function isCurrent(token: number, id: string): boolean {
  return mounted && token === generation && expanded.value && props.active && linked.value && props.action.id === id
}

/** Nothing of an inspection survives: no detail, no in-flight answer, and the disclosure is closed again. */
function closeInspection(): void {
  generation += 1
  expanded.value = false
  detail.value = null
  reading.value = false
  readFailed.value = false
}

/** The one read: an explicit expansion or an explicit retry, never a mount or a navigation. */
async function readInput(): Promise<void> {
  if (!linked.value || !props.active) return
  const token = ++generation
  const id = props.action.id
  reading.value = true
  readFailed.value = false
  try {
    const fetched = await inbox.get(id)
    if (!isCurrent(token, id)) return
    // An answer for another request is not this action's input: it is a failure with a retry, never a preview.
    if (fetched === null || typeof fetched !== 'object' || fetched.id !== id) {
      detail.value = null
      readFailed.value = true
      return
    }
    detail.value = fetched
  } catch {
    // Intentional: a denied, stale or failed read is the inline retry state, not a toast — the masked preview
    // above stays readable either way, and the reader chooses when to try again.
    if (!isCurrent(token, id)) return
    detail.value = null
    readFailed.value = true
  } finally {
    if (token === generation) reading.value = false
  }
}

/** "Review input" opens and reads; the same control on an open inspection closes it and drops what was read. */
function toggleInspection(): void {
  if (expanded.value) {
    // Closing also cancels a read that is still running: the control stays available while loading rather
    // than trapping the reader on a request that never answers.
    closeInspection()
    return
  }
  // A card the review is not on cannot be opened: its control is disabled, and an activation that still
  // reached it (a stale keystroke, a test) must not start a read for a request nobody is looking at.
  if (!props.active || !linked.value) return
  expanded.value = true
  void readInput()
}

// A card the review moved away from keeps no detail, and its in-flight answer is dropped.
watch(() => props.active, (isActive) => { if (!isActive) closeInspection() })
// A replacement is a different request: the id (and its link) is what a read belongs to.
watch(() => `${props.action.id}\u0000${props.action.approvalId ?? ''}`, () => closeInspection())
onBeforeUnmount(() => {
  mounted = false
  generation += 1
})

/** SSR-safe unique id, so the control's `aria-controls` names the region it opens. */
const baseId = useId()
const inputRegionId = `${baseId}-input`
</script>

<template>
  <div v-if="!decided" class="min-w-0 rounded-md border border-border bg-card p-3 text-sm" data-testid="thread-action">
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
    <!--
      US-006: the frozen request this action asked for, read only when the reader asks for it. It stays a
      read-only disclosure beside the decision controls — inspection never decides — and it is offered on an
      expired or undecidable action too, because reading what was submitted is not a decision.
    -->
    <template v-if="linked">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="mt-2"
        :aria-expanded="expanded"
        :aria-controls="inputRegionId"
        :disabled="!props.active"
        data-testid="thread-action-review-input"
        @click="toggleInspection()"
      >
        {{ expanded ? t('fleet.threads.action.hideInput') : t('fleet.threads.action.reviewInput') }}
      </Button>
      <section
        v-if="expanded"
        :id="inputRegionId"
        :aria-label="t('fleet.threads.action.inputRegion')"
        class="mt-2 min-w-0 space-y-2 [overflow-wrap:anywhere]"
        data-testid="thread-action-input"
      >
        <p v-if="reading" role="status" class="text-xs text-muted-foreground" data-testid="thread-action-input-loading">
          {{ t('fleet.threads.action.inputLoading') }}
        </p>
        <template v-else-if="detail !== null">
          <ApprovalsApprovalInputPreview :detail="detail" />
        </template>
        <template v-else-if="readFailed">
          <p role="alert" class="text-xs text-status-rejected" data-testid="thread-action-input-failed">
            {{ t('fleet.threads.action.inputFailed') }}
          </p>
          <Button type="button" variant="outline" size="sm" data-testid="thread-action-input-retry" @click="readInput()">
            {{ t('common.retry') }}
          </Button>
        </template>
      </section>
    </template>
  </div>
</template>
