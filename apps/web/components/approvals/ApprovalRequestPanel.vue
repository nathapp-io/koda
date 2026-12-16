<template>
  <section class="min-w-0 space-y-4 text-sm" data-testid="approval-request-panel">
    <div class="min-w-0 space-y-2">
      <template v-if="kind === 'generic'">
        <h3 v-if="creation === null" class="font-medium">{{ t('approvals.panel.input') }}</h3>
        <!-- US-004: project, requester and time left, beside the decision this card asks for. -->
        <p v-if="contextLine !== null" class="break-words text-xs text-muted-foreground" data-testid="approval-request-context">
          {{ contextLine }}
        </p>
        <!-- US-004: the structured read-only preview; the frozen JSON stays one disclosure below it. -->
        <ApprovalsApprovalInputPreview :detail="request" :show-raw="false" />
      </template>
      <!-- US-004: exactly one raw disclosure per authorized detail, generic and fleet keys alike. -->
      <details class="min-w-0" data-testid="approval-request-raw">
        <summary class="cursor-pointer text-xs text-muted-foreground">{{ t('approvals.panel.rawInput') }}</summary>
        <pre
          class="mt-2 max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs"
          data-testid="approval-request-input"
        >{{ inputText }}</pre>
      </details>
    </div>
    <div v-if="request.decisions.length" class="space-y-2">
      <h3 class="font-medium">{{ t('approvals.panel.decisions') }}</h3>
      <ul class="space-y-1" data-testid="approval-request-decisions">
        <li v-for="decision in request.decisions" :key="decision.id">
          <span class="font-medium">{{ decision.deciderName ?? decision.deciderId }}</span>
          · <span>{{ t(`approvals.panel.decision.${decision.decision}`) }}</span>
          · <time class="text-muted-foreground" :datetime="decision.decidedAt">{{ dates.dateTime(decision.decidedAt) }}</time>
          <span v-if="decision.comment !== null" class="[overflow-wrap:anywhere]"> · {{ decision.comment }}</span>
        </li>
      </ul>
    </div>
    <!-- US-004: a fleet key decides through its own panel, worded from the payload it froze. -->
    <ApprovalsApprovalRequestBashPanel
      v-if="kind === 'bash'"
      :request="request"
      :can-decide="actions.decide"
      :busy="busy"
      :now="now"
      :expired="expired"
      :project-slug="projectSlug ?? null"
      @decide="emit('decide', $event)"
    />
    <ApprovalsApprovalRequestBudgetPanel
      v-else-if="kind === 'budget'"
      :request="request"
      :can-decide="actions.decide"
      :busy="busy"
      :expired="expired"
      @decide="emit('decide', $event)"
    />
    <form v-else-if="actions.decide" class="space-y-2" @submit.prevent="approve">
      <!-- US-004: a batch is one approval, and the control that sends it says so. -->
      <p v-if="approvalScope !== null" class="text-xs font-medium" data-testid="approval-request-approved-scope">
        {{ approvalScope }}
      </p>
      <label for="approval-request-comment">{{ t('approvals.panel.comment') }}</label>
      <Textarea id="approval-request-comment" v-model="comment" :aria-invalid="commentError ? 'true' : undefined" :aria-describedby="commentError ? 'approval-request-comment-error' : undefined" :disabled="busy" :placeholder="t('approvals.panel.commentPlaceholder')" data-testid="approval-request-comment" />
      <p v-if="commentError" id="approval-request-comment-error" role="alert" class="text-status-rejected" data-testid="approval-request-comment-error">{{ commentError }}</p>
      <div class="flex flex-wrap gap-2">
        <Button type="submit" :disabled="busy" data-testid="approval-request-approve">{{ t('approvals.panel.approve') }}</Button>
        <Button type="button" variant="outline" :disabled="busy" data-testid="approval-request-reject" @click="reject">{{ t('approvals.panel.reject') }}</Button>
      </div>
    </form>
    <!-- US-009 (02-01): a pending request past its deadline offers no decision until it is re-read. -->
    <p v-if="expired" class="text-muted-foreground" data-testid="approval-request-expiry-checking">
      {{ t('approvals.panel.expiryChecking') }}
    </p>
    <Button v-if="actions.cancel" type="button" variant="outline" :disabled="busy" data-testid="approval-request-cancel" @click="emit('cancel')">{{ t('approvals.panel.cancel') }}</Button>
    <!-- US-004: a settled fleet request shows what became of it, and nothing left to answer. -->
    <ApprovalsApprovalRequestOutcome v-if="settled && kind !== 'generic'" :request="request" />
  </section>
</template>

<script setup lang="ts">
/**
 * P3b US-003, extended by US-004: the decide surface of one engine request.
 *
 * The generic form (a comment, Approve and Reject) is all most keys need. The two fleet keys carry a
 * payload the generic form cannot word — a bash ask offers nax's own choices, a budget stop asks for a
 * raised limit — so `requestPanelKind` picks their panel, and a settled fleet request shows its
 * outcome. This panel never posts: it emits the engine body and the inbox sends it.
 *
 * US-009 (02-01) adds the deadline: a pending request the countdown has run past offers no decision —
 * generic, bash and budget surfaces alike, and no Cancel — says its status is being checked instead,
 * and asks the inbox once (`expired`) to re-read it.
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { focusById } from '~/lib/focus-target'
import { useApprovalCountdown } from '~/composables/useApprovalCountdown'
import { decodeApprovalPreview } from '~/lib/approval-preview'
import type { CreationPreview } from '~/lib/approval-preview'
import { requestPanelKind } from '~/lib/approval-request-fleet'
import { buildCommentSchema, requestExpired, viewerActions } from '~/lib/approval-requests'
import { countdownText, secondsLeft } from '~/lib/fleet-approvals'
import { useLocalDates } from '~/lib/local-dates'
import type { ApprovalCommentDrafts } from '~/composables/useApprovalCommentDrafts'
import type { ApprovalRequestDetail, DecideRequestBody } from '~/lib/approval-requests'

const props = defineProps<{
  request: ApprovalRequestDetail
  userId: string | null
  busy: boolean
  /** The request's project slug, when the surface knows it: what a bash ask links its job with. */
  projectSlug?: string | null
  /**
   * web-ux-p2-fixes US-007: the inbox's per-request comment drafts. When absent (a standalone mount)
   * the panel keeps its own draft in local state instead.
   */
  commentDrafts?: ApprovalCommentDrafts | null
}>()
const emit = defineEmits<{
  (event: 'decide', body: DecideRequestBody): void
  (event: 'cancel'): void
  /** US-009: this pending request has run out of time; the inbox re-reads it once. */
  (event: 'expired', id: string): void
}>()
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const { now } = useApprovalCountdown()
/**
 * The comment draft: the inbox's store when one is injected (so a collapsed row keeps its draft and
 * each request has its own), otherwise a local ref for a standalone mount.
 */
const localComment = ref('')
const comment = computed<string>({
  get: () => (props.commentDrafts ? props.commentDrafts.read(props.request.id) : localComment.value),
  set: (value: string) => {
    if (props.commentDrafts) props.commentDrafts.write(props.request.id, value)
    else localComment.value = value
  },
})
const commentError = ref('')
watch(comment, (value) => {
  if (commentError.value !== '' && commentSchema.value.safeParse({ comment: value }).success) commentError.value = ''
})
/** US-009: the countdown's own moment decides expiry, so the panel keeps no second clock. */
const nowMs = computed(() => now.value.getTime())
const expired = computed(() => requestExpired(props.request, nowMs.value))
const actions = computed(() => viewerActions(props.request, props.userId, nowMs.value))
const kind = computed(() => requestPanelKind(props.request))
const settled = computed(() => props.request.status !== 'pending')
const inputText = computed(() => JSON.stringify(props.request.input, null, 2) ?? 'undefined')

/** US-004: what the frozen input is, decoded once here and again inside the preview it renders. */
const preview = computed(() => decodeApprovalPreview(props.request))
const creation = computed<CreationPreview | null>(() => (preview.value.kind === 'creation' ? preview.value : null))

/** "Approve creating 9 tickets": one decision, and its own words beside the buttons it belongs to. */
const approvalScope = computed(() => {
  const count = creation.value?.rows.length ?? 0
  if (count === 0) return null
  return t(count === 1 ? 'approvals.preview.creation.approveOne' : 'approvals.preview.creation.approveMany', { count })
})

/**
 * The review card's second line: project, requester and the time left. Only what is known is shown —
 * a project whose name this surface cannot resolve is left out rather than guessed from its id.
 */
const contextLine = computed(() => {
  const slug = props.projectSlug ?? null
  const project = slug !== null && slug !== '' ? slug : (props.request.projectId === null ? t('approvals.inbox.noProject') : null)
  const parts = [
    project,
    t('approvals.preview.context.requestedBy', { name: props.request.actorName ?? props.request.actorId }),
  ]
  const seconds = props.request.expiresAt === null ? null : secondsLeft(props.request.expiresAt, now.value)
  if (seconds !== null && seconds > 0) parts.push(t('approvals.preview.context.expiresIn', { time: countdownText(seconds) }))
  return parts.filter((part): part is string => part !== null).join(' · ')
})

const commentSchema = computed(() => buildCommentSchema(t))

function body(decision: 'approve' | 'reject'): void {
  const result = commentSchema.value.safeParse({ comment: comment.value })
  if (!result.success) {
    commentError.value = result.error.issues[0]?.message ?? ''
    void nextTick(() => { focusById('approval-request-comment') })
    return
  }
  commentError.value = ''
  const trimmed = result.data.comment.trim()
  emit('decide', { decision, ...(trimmed === '' ? {} : { comment: trimmed }) })
}
function approve(): void { body('approve') }
function reject(): void { body('reject') }

/**
 * US-009: ask the inbox to re-read the request, once per request id.
 *
 * The event is the inbox's cue to make one `GET /approvals/:id` — the panel owns no request of its
 * own. Every countdown tick after the deadline sees the same expired row, and a re-read that hands
 * the panel a new `request` prop for the same id is still the one request, so the id is remembered
 * and the inbox is never drawn into a loop by a request the engine still answers as pending.
 */
const announced = new Set<string>()
function announceExpired(): void {
  if (!expired.value) return
  const id = props.request.id
  if (announced.has(id)) return
  announced.add(id)
  emit('expired', id)
}
onMounted(announceExpired)
watch([expired, () => props.request.id], announceExpired)
</script>
