<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import FlowRetryControl from '~/components/fleet/flows/FlowRetryControl.vue'
import type { FlowRetryView } from '~/composables/useFlowRetry'
import { elapsedSeconds, flowStageOf } from '~/lib/thread-flow-status'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'
import { flowStepKey } from '~/lib/fleet-flows'
import { inboxHref } from '~/lib/approval-requests'

const props = defineProps<{ slug: string; status: ThreadFlowStatus | null; retry?: FlowRetryView }>()
const emit = defineEmits<{
  (event: 'needs-you'): void
  (event: 'start-again', payload: { flowId: string; repoId: string }): void
  (event: 'retry-step'): void
  (event: 'open-flow-tab'): void
}>()
const { t } = useI18n()
const stageStateClasses: Record<ThreadFlowStatus['stages'][number]['state'], string> = {
  done: 'border-border bg-muted text-muted-foreground',
  current: 'border-primary bg-primary text-primary-foreground',
  // Outlined chips use the readable accent/status text tokens, not the fill colours: `--primary`
  // (3.6:1) and `--destructive` (2.68:1) as text on a dark card fail WCAG AA (token-contrast.spec).
  waiting: 'border-primary text-link',
  failed: 'border-destructive text-status-rejected',
  pending: 'border-dashed border-border text-muted-foreground',
}
const LINK = 'text-link underline underline-offset-4'
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => { timer = setInterval(() => { now.value = Date.now() }, 10_000) })
onBeforeUnmount(() => { if (timer !== null) clearInterval(timer) })

const elapsed = (): string | null => {
  const seconds = elapsedSeconds(props.status?.stepStartedAt ?? null, now.value)
  if (seconds === null) return null
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return minutes > 0 ? `${minutes}m ${remainder}s` : `${remainder}s`
}
const line = (): string => {
  const status = props.status
  if (status === null) return ''
  if (status.kind === 'needs') return t('fleet.threads.flowStrip.needs', { count: status.questionCount })
  if (status.kind === 'waiting_merge') return t('fleet.threads.flowStrip.waitingMerge')
  if (status.kind === 'approval') return t('fleet.threads.flowStrip.approval')
  if (status.kind === 'done') return status.prNumber === null
    ? t('fleet.threads.flowStrip.done')
    : t('fleet.threads.flowStrip.donePr', { number: status.prNumber })
  const stepKey = flowStepKey(status.currentStep)
  const step = stepKey === null ? null : t(stepKey)
  if (status.kind === 'running') return step === null
    ? t('fleet.threads.flowStrip.starting')
    : t('fleet.threads.flowStrip.running', { step })
  if (status.kind === 'stopped') {
    const stage = flowStageOf(status.currentStep)
    return stage === null
      ? t('fleet.threads.flowStrip.stopped')
      : t('fleet.threads.flowStrip.stoppedAt', { stage: t(`fleet.flows.step.${stage}`) })
  }
  return ''
}
const next = (): string | null => {
  const stage = props.status?.nextStage
  return stage === null || stage === undefined || flowStepKey(props.status?.currentStep ?? null) === null
    ? null
    : t('fleet.threads.flowStrip.next', { stage: t(`fleet.flows.step.${stage}`) })
}
</script>

<template>
  <section v-if="status" data-testid="thread-flow-strip" class="shrink-0 rounded-lg border border-border bg-card p-3 text-sm">
    <div role="list" class="mb-2 flex items-center gap-2" :aria-label="t('fleet.threads.flowStrip.stages')">
      <span v-for="stage in status.stages" :key="stage.stage" role="listitem" data-testid="thread-flow-stage" :data-state="stage.state" :aria-current="['current', 'failed', 'waiting'].includes(stage.state) ? 'step' : undefined" :class="['rounded-full border px-2 py-0.5 text-xs', stageStateClasses[stage.state]]">
        <span data-testid="thread-flow-stage-label">{{ t(`fleet.flows.step.${stage.stage}`) }}</span>
        <span class="sr-only">{{ t(`fleet.threads.flowStrip.stageState.${stage.state}`) }}</span>
      </span>
    </div>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <p>{{ line() }}</p>
      <p v-if="status.kind === 'stopped' && status.stopReason">{{ t(`fleet.flows.stopReason.${status.stopReason}`) }}</p>
      <p v-if="status.kind === 'stopped' && status.stopDetail">{{ status.stopDetail.length > 160 ? `${status.stopDetail.slice(0, 160)}…` : status.stopDetail }}</p>
      <span v-if="status.kind === 'running' && status.stepStartedAt !== null && elapsed() !== null" data-testid="thread-flow-elapsed">{{ elapsed() }}</span>
      <span v-if="status.kind === 'running' && next()">{{ next() }}</span>
      <NuxtLink v-if="status.kind === 'running' && status.currentJobId" :class="LINK" :to="`/${slug}/fleet/jobs/${status.currentJobId}`">{{ t('fleet.threads.flowStrip.viewJob') }}</NuxtLink>
      <NuxtLink v-if="status.kind === 'approval' && typeof status.approvalRequestId === 'string' && status.approvalRequestId.length > 0" :class="LINK" :to="inboxHref(slug, status.approvalRequestId)" data-testid="thread-flow-open-approval">{{ t('fleet.threads.flowStrip.openApproval') }}</NuxtLink>
      <Button v-if="status.kind === 'needs'" type="button" size="sm" @click="emit('needs-you')">{{ t('fleet.threads.flowStrip.goToIt') }}</Button>
      <NuxtLink v-if="status.kind === 'waiting_merge' || status.kind === 'done'" :class="LINK" :to="`/${slug}/flows/${status.flowId}`">{{ t('fleet.threads.flowStrip.openFlow') }}</NuxtLink>
      <template v-if="status.kind === 'stopped'">
        <NuxtLink :class="LINK" :to="`/${slug}/flows/${status.flowId}`">{{ t('fleet.threads.flowStrip.details') }}</NuxtLink>
        <FlowRetryControl v-if="props.retry" :slug="slug" :job-id="status.retryJobId" :blocked="status.retryBlocked" :retry="props.retry" @retry="emit('retry-step')" />
        <Button type="button" variant="outline" size="sm" @click="emit('start-again', { flowId: status.flowId, repoId: status.repoId })">{{ t('fleet.threads.flowStrip.startAgain') }}</Button>
      </template>
      <Button v-if="status.liveCount > 1" type="button" variant="outline" size="sm" @click="emit('open-flow-tab')">{{ t('fleet.threads.flowStrip.more', { count: status.liveCount - 1 }) }}</Button>
      <span>{{ t('fleet.threads.flowStrip.cost', { spent: status.spentUsd, cap: status.costCapUsd }) }}</span>
    </div>
  </section>
</template>
