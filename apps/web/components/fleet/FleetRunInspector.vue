<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import { extractApiError } from '~/composables/useApi'
import { pendingApproval } from '~/lib/approval-requests'
import { canCancelJob, canRequeueJob, isTerminalJobState, safePrUrl } from '~/lib/fleet-jobs'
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
}))
const job = ref<FleetJobDto | null>(null)
const failed = ref(false)
const busy = ref(false)
const confirmation = ref<'cancel' | 'requeue' | null>(null)
const approvalId = ref<string | null>(null)
const canCancel = computed(() => job.value && !job.value.cancelRequestedAt && !approvalId.value && canCancelJob(job.value, viewer.value))
const canRetry = computed(() => job.value && canRequeueJob(job.value, viewer.value))
const pr = computed(() => safePrUrl(job.value?.resultPrUrl))
const review = computed(() => {
  const current = job.value
  if (!viewer.value.canDispatch || !current || !pr.value || current.command !== 'RUN' || current.state !== 'COMPLETED') return null
  const match = new URL(pr.value).pathname.match(/\/(?:pull|merge_requests)\/([1-9]\d*)\/?$/)
  if (!match || Number(match[1]) > 2147483647) return null
  return { path: `/${props.slug}/fleet/dispatch`, query: { command: 'REVIEW', repoId: current.repoId, prNumber: match[1] } }
})

let revision = 0
async function load() {
  const request = ++revision
  failed.value = false
  try {
    const detail = await api.get(props.summary.id)
    if (revision !== request) return
    if (detail.state !== job.value?.state || detail.cancelRequestedAt) confirmation.value = null
    if (isTerminalJobState(detail.state) || detail.cancelRequestedAt) approvalId.value = null
    else if (approvalId.value) {
      // A refused or expired cancellation leaves the job itself unchanged.
      const requestId = approvalId.value
      const approval = await approvals.get(requestId).catch(() => null)
      if (revision !== request) return
      if (approval?.id === requestId && approval.status !== 'pending') approvalId.value = null
    }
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

async function confirm() {
  const action = confirmation.value
  if (!job.value || busy.value || !action || !(action === 'cancel' ? canCancel.value : canRetry.value)) return
  busy.value = true
  revision++
  try {
    if (action === 'cancel') {
      const result = await api.cancel(job.value.id)
      if (pendingApproval(result, 'fleet.job.cancel')) {
        approvalId.value = result.id
        toast.success(t('fleet.jobs.toast.cancelPendingApproval', { id: result.id }))
      }
      else toast.success(t('fleet.jobs.toast.cancelRequested'))
    }
    else {
      await api.requeue(job.value.id)
      toast.success(t('fleet.jobs.toast.requeued'))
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
      <p v-if="approvalId" role="status">{{ t('fleet.jobs.toast.cancelPendingApproval', { id: approvalId }) }}</p>
      <div v-if="confirmation" class="flex flex-wrap items-center gap-2">
        <p>{{ t(confirmation === 'cancel' ? 'fleet.jobs.history.confirmCancel' : 'fleet.jobs.history.confirmRetry') }}</p>
        <Button size="sm" variant="outline" :disabled="busy" @click="confirmation = null">{{ t('fleet.jobs.history.back') }}</Button>
        <Button size="sm" :variant="confirmation === 'cancel' ? 'destructive' : 'default'" :disabled="busy" data-testid="run-confirm" @click="confirm">{{ t(`fleet.jobs.actions.${confirmation}`) }}</Button>
      </div>
      <Button v-else-if="canCancel" size="sm" variant="outline" data-testid="run-cancel" @click="confirmation = 'cancel'">{{ t('fleet.jobs.actions.cancel') }}</Button>
      <Button v-else-if="canRetry" size="sm" variant="outline" data-testid="run-retry" @click="confirmation = 'requeue'">{{ t('fleet.jobs.actions.requeue') }}</Button>
    </template>
    <p v-else role="status">{{ t('common.loading') }}</p>
  </div>
</template>
