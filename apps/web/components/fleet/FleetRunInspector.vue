<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { extractApiError } from '~/composables/useApi'
import { inboxHref, pendingApproval } from '~/lib/approval-requests'
import { REQUEUEABLE_JOB_STATES, canCancelJob, canRequeueJob, isTerminalJobState, safePrUrl } from '~/lib/fleet-jobs'
import { focusById } from '~/lib/focus-target'
import type { FleetJobDto } from '~/lib/fleet-types'

const props = defineProps<{ slug: string; summary: FleetJobDto }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useFleetJobs(props.slug)
const approvals = useApprovalInbox()
const auth = useAuth()
const toast = useAppToast()
const { permissions } = useProjectPermissions(props.slug)
const viewer = computed(() => ({
  userId: auth.user.value?.id ?? null,
  canCancel: permissions.value.has('fleet.job.cancel'),
  canRequeue: permissions.value.has('fleet.job.requeue'),
  canDispatch: permissions.value.has('fleet.job.dispatch'),
  // US-009: the viewer shape the shared job rules take. Dismiss and undo are offered on the job page.
  canDismiss: permissions.value.has('fleet.job.dismiss'),
}))
const job = ref<FleetJobDto | null>(null)
const failed = ref(false)
const busy = ref(false)
const confirmation = ref<'cancel' | 'requeue' | null>(null)
/**
 * US-001: a gated cancel or requeue answers a pending approval request, held for this tab under one
 * key per operation, so a repeat of the same ask is not offered (and not reported as done). The
 * store outlives this component: the fleet list collapses and reopens the inspector.
 */
const held = useHeldRequests()
const cancelKey = computed(() => `fleet.job.cancel:${props.summary.id}`)
const requeueKey = computed(() => `fleet.job.requeue:${props.summary.id}`)
/** Both writes submit nothing: the action names its job, so the held fingerprint is the empty payload. */
const EMPTY_PAYLOAD = requestFingerprint({})
/** The request this tab is still waiting on for each action, or null when the action is offered. */
const cancelHold = computed(() => held.held(cancelKey.value))
const requeueHold = computed(() => held.held(requeueKey.value))
const canCancel = computed(() => job.value !== null && cancelHold.value === null && canCancelJob(job.value, viewer.value))
const canRetry = computed(() => job.value !== null && requeueHold.value === null && canRequeueJob(job.value, viewer.value))
const pr = computed(() => safePrUrl(job.value?.resultPrUrl))
const review = computed(() => {
  const current = job.value
  if (!viewer.value.canDispatch || !current || !pr.value || current.command !== 'RUN' || current.state !== 'COMPLETED') return null
  const match = new URL(pr.value).pathname.match(/\/(?:pull|merge_requests)\/([1-9]\d*)\/?$/)
  if (!match || Number(match[1]) > 2147483647) return null
  return { path: `/${props.slug}/fleet/dispatch`, query: { command: 'REVIEW', repoId: current.repoId, prNumber: match[1] } }
})

let revision = 0

/**
 * US-001: releases the holds this reloaded job has left behind, and answers whether this load is
 * still the newest one. A cancellation the job itself shows (or a job that ended) owes nothing to a
 * cancel request; a job that left the requeueable states has been requeued, which settles its retry.
 * Otherwise the pending request is re-read: a rejected or expired request leaves the job unchanged,
 * so only the request can say the hold is over. A terminal state does not release the retry hold —
 * every requeueable state is terminal, and `confirm()` reloads right after the pending answer.
 */
async function releaseSettledHolds(detail: FleetJobDto, request: number): Promise<boolean> {
  if (isTerminalJobState(detail.state) || detail.cancelRequestedAt !== null) held.release(cancelKey.value)
  if (!REQUEUEABLE_JOB_STATES.includes(detail.state)) held.release(requeueKey.value)
  for (const key of [cancelKey.value, requeueKey.value]) {
    const current = held.held(key)
    if (current === null) continue
    const approval = await approvals.get(current.requestId).catch(() => null)
    if (revision !== request) return false
    if (approval?.id === current.requestId && approval.status !== 'pending') held.release(key)
  }
  return true
}

async function load() {
  const request = ++revision
  failed.value = false
  try {
    const detail = await api.get(props.summary.id)
    if (revision !== request) return
    if (detail.state !== job.value?.state || detail.cancelRequestedAt) confirmation.value = null
    if (!await releaseSettledHolds(detail, request)) return
    job.value = detail
  }
  catch {
    if (revision !== request) return
    job.value = null
    confirmation.value = null
    failed.value = true
  }
}
watch(() => props.summary, () => { if (!busy.value) void load() }, { immediate: true })
let mounted = true
onBeforeUnmount(() => { mounted = false; revision++ })

/**
 * US-004: the confirmation replaces the trigger the reader pressed, so focus moves onto the option
 * that keeps the job running. Dismissing it re-renders the trigger, so focus returns there.
 */
function askConfirmation(action: 'cancel' | 'requeue'): void {
  confirmation.value = action
  void nextTick(() => { focusById('fleet-run-inspector-keep-running') })
}

function dismissConfirmation(): void {
  const trigger = confirmation.value === 'requeue' ? 'fleet-run-inspector-retry' : 'fleet-run-inspector-cancel'
  confirmation.value = null
  void nextTick(() => { focusById(trigger) })
}

async function confirm() {
  const action = confirmation.value
  if (!job.value || busy.value || !action || !(action === 'cancel' ? canCancel.value : canRetry.value)) return
  busy.value = true
  revision++
  try {
    if (action === 'cancel') {
      const result = await api.cancel(job.value.id)
      if (pendingApproval(result, 'fleet.job.cancel')) {
        held.hold(cancelKey.value, { requestId: result.id, fingerprint: EMPTY_PAYLOAD })
        toast.success(t('fleet.jobs.toast.cancelPendingApproval', { id: result.id }))
      }
      else toast.success(t('fleet.jobs.toast.cancelRequested'))
    }
    else {
      const result = await api.requeue(job.value.id)
      if (pendingApproval(result, 'fleet.job.requeue')) {
        held.hold(requeueKey.value, { requestId: result.id, fingerprint: EMPTY_PAYLOAD })
        toast.success(t('fleet.jobs.toast.requeuePendingApproval', { id: result.id }))
      }
      else toast.success(t('fleet.jobs.toast.requeued'))
    }
  }
  catch (error) {
    toast.error(extractApiError(error))
  }
  finally {
    confirmation.value = null
    job.value = null
    busy.value = false
    emit('changed')
    if (mounted) await load()
  }
}
</script>

<template>
  <div class="space-y-3 border-t bg-muted/30 p-4 text-sm" data-testid="run-inspector">
    <ErrorState v-if="failed" @retry="load()" />
    <template v-else-if="job">
      <p class="break-all font-mono text-xs">{{ job.resultBranch || job.ref }}<span v-if="job.resultSha"> · {{ job.resultSha.slice(0, 8) }}</span></p>
      <p v-if="job.escalationReason || job.stateReason" class="break-words">{{ job.escalationReason || job.stateReason }}</p>
      <div class="flex flex-wrap gap-x-4 gap-y-2 text-link">
        <NuxtLink :to="`/${slug}/fleet/jobs/${job.id}`">{{ t('fleet.jobs.history.open') }}</NuxtLink>
        <NuxtLink v-if="permissions.has('fleet.repo.config.read') && job.repoId" :to="`/${slug}/fleet/repos/${job.repoId}/config`">{{ t('fleet.jobs.history.config') }}</NuxtLink>
        <template v-if="permissions.has('ticket.read')">
          <NuxtLink v-for="ticket in job.tickets" :key="ticket.ref" :to="`/${slug}/tickets/${ticket.ref}`" class="break-words">{{ ticket.ref }} · {{ ticket.title }}</NuxtLink>
        </template>
        <a v-if="pr" :href="pr" target="_blank" rel="noopener noreferrer">{{ t('fleet.jobs.detail.pr') }} ↗</a>
        <NuxtLink v-if="review" data-testid="run-review" :to="review">{{ t('fleet.tickets.next.review') }}</NuxtLink>
      </div>
      <p v-if="job.cancelRequestedAt && !isTerminalJobState(job.state)" role="status">{{ t('fleet.jobs.toast.cancelRequested') }}</p>
      <p v-if="cancelHold" role="status">
        <NuxtLink :to="inboxHref(slug, cancelHold.requestId)" class="text-link underline" data-testid="run-cancel-pending">{{ t('fleet.jobs.toast.cancelPendingApproval', { id: cancelHold.requestId }) }}</NuxtLink>
      </p>
      <p v-if="requeueHold" role="status">
        <NuxtLink :to="inboxHref(slug, requeueHold.requestId)" class="text-link underline" data-testid="run-retry-pending">{{ t('fleet.jobs.toast.requeuePendingApproval', { id: requeueHold.requestId }) }}</NuxtLink>
      </p>
      <div v-if="confirmation" class="flex flex-wrap items-center gap-2">
        <p>{{ t(confirmation === 'cancel' ? 'fleet.jobs.history.confirmCancel' : 'fleet.jobs.history.confirmRetry') }}</p>
        <Button id="fleet-run-inspector-keep-running" size="sm" variant="outline" :disabled="busy" @click="dismissConfirmation()">{{ t('fleet.jobs.history.back') }}</Button>
        <Button size="sm" :variant="confirmation === 'cancel' ? 'destructive' : 'default'" :disabled="busy" data-testid="run-confirm" @click="confirm">{{ t(`fleet.jobs.actions.${confirmation}`) }}</Button>
      </div>
      <Button v-else-if="canCancel" id="fleet-run-inspector-cancel" size="sm" variant="outline" data-testid="run-cancel" @click="askConfirmation('cancel')">{{ t('fleet.jobs.actions.cancel') }}</Button>
      <Button v-else-if="canRetry" id="fleet-run-inspector-retry" size="sm" variant="outline" data-testid="run-retry" @click="askConfirmation('requeue')">{{ t('fleet.jobs.actions.requeue') }}</Button>
    </template>
    <p v-else role="status">{{ t('common.loading') }}</p>
  </div>
</template>
