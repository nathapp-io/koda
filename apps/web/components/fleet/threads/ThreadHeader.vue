<script setup lang="ts">
import { computed, ref } from 'vue'
import { tokenText } from '~/lib/fleet-analytics-format'
import type { FleetRunnerSummary } from '~/lib/fleet-types'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'
import { needsYouItems } from '~/lib/thread-needs-you'
import { costText, estimatedCostText, isUnmeteredThread, sessionLabel } from '~/lib/thread-view'

interface ThreadHeaderActions {
  isCreator: boolean
  canManage: boolean
  canMove: boolean
  archived: boolean
  maxCostUsd: string
  worktrees: ThreadWorktreeDto[]
  archiveReopen: number
  flowStatus: ThreadFlowStatus | null
}
const props = defineProps<{ thread: ThreadDetailDto; runners: FleetRunnerSummary[]; projectSlug?: string; specAvailable?: boolean; mocksOnly?: boolean; actions?: ThreadHeaderActions }>()
const emit = defineEmits<{
  (event: 'open-spec'): void
  (event: 'endSession'): void
  (event: 'raiseCap', value: number): void
  (event: 'archive', payload: { force: boolean }): void
  (event: 'move'): void
}>()
const { t } = useI18n()
const controls = ref<{ openCap: () => void } | null>(null)

const pendingCount = computed(() => (props.thread.pendingActions?.length ?? 0) + (props.thread.pendingApprovals?.length ?? 0))
const attentionCount = computed(() => props.actions
  ? needsYouItems(props.thread, props.actions.flowStatus).length
  : pendingCount.value)
function jumpToReview() {
  const target = document.getElementById(props.actions ? 'needs-you-first' : 'thread-review')
  target?.scrollIntoView({ block: 'start' })
  target?.focus({ preventScroll: true })
}
const runner = computed(() => props.runners.find(r => r.id === props.thread.runnerId) ?? null)
const skillNames = computed(() => props.thread.skills.flatMap(source => source.skills.map(skill => skill.name)))
const totalTokens = computed(() => (props.thread.tokens ? props.thread.tokens.input + props.thread.tokens.output : null))
const featureLabel = computed(() => {
  if (props.thread.kind === 'PROJECT') return t('fleet.threads.kind.project')
  if (props.thread.kind === 'WORKSPACE') return props.thread.homeProject?.name ?? t('fleet.threads.kind.workspace')
  return `feat/${props.thread.feature}`
})
const costLabel = computed(() => {
  if (isUnmeteredThread(props.thread)) {
    const estimate = estimatedCostText(props.thread)
    return estimate !== null
      ? t('fleet.threads.detail.estimated', { amount: estimate })
      : t('fleet.threads.detail.unmetered')
  }
  return costText(props.thread)
})
</script>

<template>
  <div class="space-y-2" data-testid="thread-header">
    <div class="flex flex-wrap items-center gap-2">
      <h1 class="min-w-0 text-xl font-semibold [overflow-wrap:anywhere]">{{ props.thread.title }}</h1>
      <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{{ featureLabel }}</span>
      <Button v-if="props.specAvailable" type="button" variant="outline" class="lg:hidden" data-testid="thread-spec-open" @click="emit('open-spec')">{{ t(props.mocksOnly ? 'fleet.mocks.tab' : 'fleet.threads.specPanel.title') }}</Button>
      <span class="rounded bg-muted px-1.5 py-0.5 text-xs">{{ props.thread.backend.kind }}<span v-if="props.thread.backend.model"> · {{ props.thread.backend.model }}</span></span>
      <Button v-if="attentionCount" class="ml-auto" size="sm" variant="outline" data-testid="thread-review-jump" @click="jumpToReview">
        {{ t('threadReview.jump', { count: attentionCount }) }}
      </Button>
      <FleetThreadsThreadControls
        v-if="props.actions"
        ref="controls"
        variant="menu"
        :is-creator="props.actions.isCreator"
        :can-manage="props.actions.canManage"
        :session-label="sessionLabel(props.thread)"
        :archived="props.actions.archived"
        :max-cost-usd="props.actions.maxCostUsd"
        :worktrees="props.actions.worktrees"
        :archive-reopen="props.actions.archiveReopen"
        :can-move="props.actions.canMove"
        @end-session="emit('endSession')"
        @raise-cap="emit('raiseCap', $event)"
        @archive="emit('archive', $event)"
        @move="emit('move')"
      />
    </div>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
      <span v-if="runner" class="inline-flex items-center gap-1.5">
        <span class="h-2 w-2 rounded-full" :class="runner.online ? 'bg-status-done' : 'bg-status-todo'" aria-hidden="true" />
        <span>{{ runner.name }}</span>
        <span class="text-xs">{{ t(runner.online ? 'fleet.common.online' : 'fleet.common.offline') }}</span>
      </span>
      <NuxtLink v-if="props.projectSlug && props.thread.ticket" :to="`/${props.projectSlug}/tickets/${props.thread.ticket.ref}`" class="text-link underline-offset-4 hover:underline" data-testid="thread-ticket-link">{{ props.thread.ticket.ref }}</NuxtLink>
      <span class="rounded bg-muted px-1.5 py-0.5 text-xs">{{ t(`fleet.threads.session.${sessionLabel(props.thread)}`) }}</span>
      <Button v-if="props.actions?.isCreator && sessionLabel(props.thread) === 'live'" type="button" variant="link" class="h-auto p-0 text-sm" data-testid="thread-end-session" @click="emit('endSession')">{{ t('fleet.threads.controls.endSession') }}</Button>
      <DropdownMenu v-if="props.actions">
        <DropdownMenuTrigger as-child>
          <Button type="button" variant="link" class="h-auto p-0 font-mono text-xs" data-testid="thread-cost">{{ costLabel }}<template v-if="props.actions.flowStatus"> · {{ t('fleet.threads.header.flowCost', { spent: props.actions.flowStatus.spentUsd, cap: props.actions.flowStatus.costCapUsd }) }}</template></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuLabel>{{ t('fleet.threads.header.threadCost', { amount: costLabel }) }}</DropdownMenuLabel>
          <DropdownMenuLabel v-if="props.actions.flowStatus">{{ t('fleet.threads.header.flowSpent', { amount: props.actions.flowStatus.spentUsd }) }}</DropdownMenuLabel>
          <DropdownMenuLabel>{{ t('fleet.threads.header.spendingCap', { amount: props.thread.maxCostUsd }) }}</DropdownMenuLabel>
          <DropdownMenuSeparator v-if="props.actions.isCreator && !props.actions.archived" />
          <DropdownMenuItem v-if="props.actions.isCreator && !props.actions.archived" data-testid="thread-cost-raise-cap" @select="controls?.openCap()">{{ t('fleet.threads.controls.raiseCap') }}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <span v-else-if="isUnmeteredThread(props.thread) && estimatedCostText(props.thread) !== null" class="font-mono text-xs" data-testid="thread-cost-estimate" :title="t('fleet.threads.detail.estimatedHint')">{{ t('fleet.threads.detail.estimated', { amount: estimatedCostText(props.thread) }) }}</span>
      <span v-else-if="isUnmeteredThread(props.thread)" class="font-mono text-xs" :title="t('fleet.threads.detail.unmeteredHint')">{{ t('fleet.threads.detail.unmetered') }}</span>
      <span v-else class="font-mono text-xs">{{ costText(props.thread) }}</span>
      <span v-if="totalTokens !== null" class="font-mono text-xs">{{ tokenText(totalTokens) }} {{ t('fleet.threads.detail.tokens') }}</span>
      <span v-for="(name, index) in skillNames" :key="`${index}-${name}`" class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{{ name }}</span>
    </div>
  </div>
</template>
