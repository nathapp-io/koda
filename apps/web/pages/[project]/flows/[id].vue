<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ApiError, extractApiError } from '~/composables/useApi'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { inboxHref } from '~/lib/approval-requests'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { useFleetFlows } from '~/composables/useFleetFlows'
import { useFlowRetry } from '~/composables/useFlowRetry'
import { useProjectMemberNames } from '~/composables/useProjectMemberNames'
import { flowStateKey, flowTitle, isLiveFlow, jobsByFeature, knownRetryBlock } from '~/lib/fleet-flows'
import { humanizeCode } from '~/lib/humanize-code'
import { knownUiMockGap } from '~/lib/ui-mock-gap'
import { useLocalDates } from '~/lib/local-dates'
import { useProjectPermissions } from '~/composables/usePermissions'
import { formatUsd } from '~/lib/fleet-jobs'
import FlowFeatureSection from '~/components/fleet/flows/FlowFeatureSection.vue'
import FlowRetryControl from '~/components/fleet/flows/FlowRetryControl.vue'
import FlowStepList from '~/components/fleet/flows/FlowStepList.vue'
import type { FleetFlowDto, FleetFlowOverviewDto } from '~/lib/fleet-flows'

definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const flowId = route.params.id as string
const i18n = useI18n()
const { t, te } = i18n
const dates = useLocalDates(i18n)
const flows = useFleetFlows(slug)
const people = useProjectMemberNames(slug)
const { permissions } = useProjectPermissions(slug)
const canAnswer = computed(() => permissions.value.has('fleet.flow.answer'))
const canStop = computed(() => permissions.value.has('fleet.flow.stop'))
const toast = useAppToast()
const { confirm } = useConfirm()
/**
 * web-ux-p1-fixes US-003: a pending stop is held under the flow's key so the Stop control is not offered again
 * (and a repeat click cannot open a second confirmation). The write submits nothing, so its fingerprint is `{}`.
 */
const held = useHeldRequests()
const stopKey = `fleet.flow.stop:${flowId}`
const STOP_FINGERPRINT = requestFingerprint({})
const stopPending = ref(false)
const stopHeld = computed(() => held.isHeld(stopKey, STOP_FINGERPRINT))
/** The request the pending stop named, read from the tab's hold so the notice outlives a remount. */
const stopPendingRequest = computed(() => held.held(stopKey)?.requestId ?? null)
const stopBlocked = computed(() => stopPending.value || stopHeld.value)
const stopNotice = computed(() => stopPending.value || stopHeld.value)
/** An answer that needs an approval keeps its link here, so the reload cannot take it away. */
const answerPending = ref(false)
const stopBusy = ref(false)
const flow = ref<FleetFlowDto | null>(null)
const overview = ref<FleetFlowOverviewDto | null>(null)
const pending = ref(true)
const failure = ref<'notFound' | 'loadFailed' | null>(null)
let pageMounted = false

const polling = useVisiblePolling(refresh, 15_000)

const stateLabel = computed(() => {
  const current = flow.value
  if (!current) return ''
  const key = flowStateKey(current.state)
  return key ? t(key) : current.state
})
const approverName = computed(() => {
  const id = flow.value?.approval?.approverId
  return id ? people.nameOf(id) ?? id : ''
})
const unknownCostText = computed(() => {
  const count = overview.value?.unknownCostCount ?? 0
  return count > 0 ? t('fleet.flows.detail.unknownCost', { count }) : ''
})
/**
 * mock-flow-checks: said when the flow's spec needed a mock and none was committed. One line for every state, because
 * the API has no fact saying whether the flow ever started.
 */
const mockGapText = computed(() => {
  const gap = knownUiMockGap(flow.value?.uiMockGap)
  if (gap === null) return ''
  const key = flow.value?.uiMockGapAcked ? 'withoutAcked' : 'without'
  return t(`fleet.flows.mocks.${key}`, { reason: t(`fleet.flows.mocks.reason.${gap}`) })
})
const groupedJobs = computed(() => jobsByFeature(overview.value?.jobs ?? [], flow.value?.features ?? []))
const stopReasonLabel = (reason: string): string => {
  const key = `fleet.flows.stopReason.${reason}`
  return te(key) ? t(key) : humanizeCode(reason)
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 404 || error.code === 40004)
}

const canStopFlow = computed(() => canStop.value && flow.value !== null && isLiveFlow(flow.value.state))

async function stopFlow(): Promise<void> {
  const current = flow.value
  if (!current || !canStopFlow.value || stopBusy.value) return
  // Checked before the confirmation opens: a disabled button does not stop a stub or keyboard handler.
  if (stopBlocked.value) return
  if (!(await confirm({
    title: t('fleet.flows.stop.confirm'),
    body: t('fleet.flows.stop.confirmBody'),
    confirmLabel: t('fleet.flows.stop.button'),
    destructive: true,
  }))) return

  stopBusy.value = true
  stopPending.value = false
  try {
    const result = await flows.stop(flowId)
    if (result.kind === 'pending') {
      held.hold(stopKey, { requestId: result.request.id, fingerprint: STOP_FINGERPRINT })
      stopPending.value = true
      toast.success(t('fleet.flows.toast.approvalRequested'))
    }
    else {
      toast.success(t('fleet.flows.toast.stopped'))
    }
  }
  catch (err: unknown) {
    toast.error(extractApiError(err))
  }
  finally {
    await load()
    stopBusy.value = false
  }
}

/** flow-retry-step: the failed step, run again in this flow. A stopped flow is not polled, so a restarted one is again. */
const flowRetry = useFlowRetry(slug, () => {
  const jobId = overview.value?.retryJobId ?? null
  const stoppedAt = flow.value?.endedAt ?? null
  return jobId === null || stoppedAt === null ? null : { flowId, jobId, stoppedAt }
}, async () => {
  await refresh()
  if (pageMounted && flow.value && isLiveFlow(flow.value.state)) polling.start()
})

async function load(): Promise<void> {
  pending.value = true
  failure.value = null
  const [flowResult, overviewResult] = await Promise.allSettled([flows.get(flowId), flows.overview(flowId)])
  if (flowResult.status === 'rejected') {
    failure.value = isNotFound(flowResult.reason) ? 'notFound' : 'loadFailed'
    flow.value = null
    overview.value = null
    polling.stop()
  }
  else {
    flow.value = flowResult.value
    overview.value = overviewResult.status === 'fulfilled' ? overviewResult.value : null
    if (!isLiveFlow(flowResult.value.state)) polling.stop()
  }
  pending.value = false
}

/** Poll reads are independent: a failed endpoint leaves its last successful data on screen. */
async function refresh(): Promise<void> {
  const [flowResult, overviewResult] = await Promise.allSettled([flows.get(flowId), flows.overview(flowId)])
  if (flowResult.status === 'fulfilled') {
    flow.value = flowResult.value
    if (!isLiveFlow(flowResult.value.state)) polling.stop()
  }
  if (overviewResult.status === 'fulfilled') overview.value = overviewResult.value
}

/**
 * A submitted answer asks the page to reload the flow. The reload is silent (it keeps the page
 * content mounted) and the pending-approval notice lives here, so the answer form's own notice
 * cannot be taken away by the reload it triggers.
 */
function onAnswered(pendingApproval?: boolean): void {
  answerPending.value = pendingApproval === true
  void refresh()
}

onMounted(() => {
  pageMounted = true
  void load().then(() => {
    if (pageMounted && flow.value && isLiveFlow(flow.value.state) && !failure.value) polling.start()
  })
  // Member names are cosmetic; an unavailable/departed member falls back to their id.
  void people.load().catch(() => undefined)
})

onBeforeUnmount(() => {
  pageMounted = false
  polling.stop()
})
</script>

<template>
  <div class="space-y-6">
    <LoadingState v-if="pending" />
    <section v-else-if="failure" role="alert" class="rounded-md border border-border p-4 text-sm">
      {{ t(`fleet.flows.detail.${failure}`) }}
    </section>
    <template v-else-if="flow">
      <PageHeader :title="flowTitle(flow) ?? t('fleet.flows.detail.title')" :subtitle="flow.branch">
        <template #actions>
          <span data-testid="fleet-flow-state" class="rounded-md border border-border px-2 py-1 text-sm">{{ stateLabel }}</span>
          <button v-if="canStopFlow" type="button" class="rounded-md border border-border px-3 py-1 text-sm" :disabled="stopBusy || stopBlocked" @click="stopFlow">
            {{ t('fleet.flows.stop.button') }}
          </button>
        </template>
      </PageHeader>

      <p v-if="stopNotice" role="status" class="text-sm">
        {{ t('fleet.flows.toast.approvalRequested') }}
        <NuxtLink class="underline" :to="inboxHref(slug, stopPendingRequest ?? undefined)">{{ t('fleet.flows.detail.openApprovals') }}</NuxtLink>
      </p>

      <p v-if="answerPending" role="status" class="text-sm">
        {{ t('fleet.flows.toast.approvalRequested') }}
        <NuxtLink class="underline" :to="`/${slug}/approvals`">{{ t('fleet.flows.answer.openApprovals') }}</NuxtLink>
      </p>

      <section class="space-y-2">
        <h2 class="text-sm font-medium">{{ t('fleet.flows.detail.overview') }}</h2>
        <dl class="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          <div><dt class="text-muted-foreground">{{ t('fleet.flows.detail.id') }}</dt><dd class="break-all font-mono text-xs text-muted-foreground">{{ flow.id }}</dd></div>
          <div><dt class="text-muted-foreground">{{ t('fleet.flows.detail.entry') }}</dt><dd>{{ t(`fleet.flows.detail.entryValue.${flow.entry}`) }}</dd></div>
          <div><dt class="text-muted-foreground">{{ t('fleet.flows.detail.branch') }}</dt><dd class="break-all">{{ flow.branch }}</dd></div>
          <div data-testid="flow-role-reviewer">
            <dt class="text-muted-foreground">{{ t('fleet.flows.detail.reviewer') }}</dt>
            <dd>
              <p>{{ t('fleet.flows.detail.roleDescription.reviewer') }}</p>
              <p class="break-all font-mono text-xs text-muted-foreground" data-testid="flow-role-reviewer-model">{{ flow.roles.reviewer }}</p>
            </dd>
          </div>
          <div data-testid="flow-role-supervisor">
            <dt class="text-muted-foreground">{{ t('fleet.flows.detail.supervisor') }}</dt>
            <dd>
              <p>{{ t('fleet.flows.detail.roleDescription.supervisor') }}</p>
              <p class="break-all font-mono text-xs text-muted-foreground" data-testid="flow-role-supervisor-model">{{ flow.roles.supervisor }}</p>
            </dd>
          </div>
          <div v-if="flow.threadId"><dt class="text-muted-foreground">{{ t('fleet.flows.detail.sourceThread') }}</dt><dd><NuxtLink class="underline" :to="`/${slug}/threads/${flow.threadId}`">{{ t('fleet.flows.detail.openThread') }}</NuxtLink></dd></div>
          <div><dt class="text-muted-foreground">{{ t('fleet.flows.detail.createdAt') }}</dt><dd>{{ dates.dateTime(flow.createdAt) }}</dd></div>
          <div><dt class="text-muted-foreground">{{ t('fleet.flows.detail.spend') }}</dt><dd>{{ formatUsd(flow.spentUsd) }} / {{ formatUsd(flow.costCapUsd) }}</dd></div>
        </dl>
        <p v-if="mockGapText" data-testid="flow-mock-gap" class="text-sm">{{ mockGapText }}</p>
        <p v-if="unknownCostText" data-testid="fleet-flow-unknown-cost" class="text-sm text-muted-foreground">{{ unknownCostText }}</p>
      </section>

      <section v-if="flow.approval" class="space-y-2">
        <h2 class="text-sm font-medium">{{ t('fleet.flows.detail.approval') }}</h2>
        <p v-if="flow.state === 'PENDING' && flow.approval.approvalRequestId" class="text-sm">
          {{ t('fleet.flows.detail.pendingApproval') }}
          <NuxtLink class="underline" :to="`/${slug}/approvals`">{{ t('fleet.flows.detail.openApprovals') }}</NuxtLink>
        </p>
        <dl v-else class="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          <div><dt class="text-muted-foreground">{{ t('fleet.flows.detail.approvalMode') }}</dt><dd>{{ t(`fleet.flows.detail.approvalModeValue.${flow.approval.mode}`) }}</dd></div>
          <div><dt class="text-muted-foreground">{{ t('fleet.flows.detail.approver') }}</dt><dd>{{ approverName }}</dd></div>
          <div v-if="flow.approval.approvedAt"><dt class="text-muted-foreground">{{ t('fleet.flows.detail.approvedAt') }}</dt><dd>{{ dates.dateTime(flow.approval.approvedAt) }}</dd></div>
        </dl>
      </section>

      <p v-if="overview?.truncated" class="text-sm text-muted-foreground">{{ t('fleet.flows.detail.truncated') }}</p>
      <p v-if="flow && !overview" role="status" class="text-sm text-muted-foreground">{{ t('fleet.flows.detail.jobsFailed') }}</p>

      <FlowFeatureSection
        v-for="feature in flow.features"
        :key="feature.feature"
        :slug="slug"
        :flow="flow"
        :feature="feature"
        :repo="overview?.repo ?? null"
        :jobs="groupedJobs.byFeature.get(feature.feature) ?? []"
        :can-answer="canAnswer"
        @answered="onAnswered"
      />

      <section v-if="groupedJobs.flowJobs.length" class="space-y-3">
        <h2 class="text-sm font-medium">{{ t('fleet.flows.detail.flowJobs') }}</h2>
        <FlowStepList :slug="slug" :jobs="groupedJobs.flowJobs" />
      </section>

      <section v-if="flow.state === 'STOPPED'" class="space-y-2">
        <h2 class="text-sm font-medium">{{ t('fleet.flows.detail.stop') }}</h2>
        <dl class="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          <div v-if="flow.stopReason"><dt class="text-muted-foreground">{{ t('fleet.flows.detail.stopReason') }}</dt><dd data-testid="flow-stop-reason">{{ stopReasonLabel(flow.stopReason) }}</dd></div>
          <div v-if="flow.stopDetail"><dt class="text-muted-foreground">{{ t('fleet.flows.detail.stopDetail') }}</dt><dd>{{ flow.stopDetail }}</dd></div>
        </dl>
        <div class="text-sm [&_button]:rounded-md [&_button]:border [&_button]:border-border [&_button]:px-3 [&_button]:py-1">
          <FlowRetryControl :slug="slug" :job-id="overview?.retryJobId ?? null" :blocked="knownRetryBlock(overview?.retryBlocked)" :retry="flowRetry.view.value" @retry="flowRetry.retry" />
        </div>
        <NuxtLink v-if="overview?.ticketRef" class="text-sm underline" :to="`/${slug}/tickets/${overview.ticketRef}`">{{ t('fleet.flows.detail.ticket', { ref: overview.ticketRef }) }}</NuxtLink>
      </section>
    </template>
  </div>
</template>
