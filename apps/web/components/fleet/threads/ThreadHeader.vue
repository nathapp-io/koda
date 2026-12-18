<script setup lang="ts">
import { computed } from 'vue'
import { tokenText } from '~/lib/fleet-analytics-format'
import type { FleetRunnerSummary } from '~/lib/fleet-types'
import type { ThreadDetailDto } from '~/lib/thread-types'
import { costText, estimatedCostText, isUnmeteredThread, sessionLabel } from '~/lib/thread-view'

/**
 * Fleet S5a §4.62 (US-006): the thread's live header — identity, runner with an online dot from
 * the runner summaries loaded with the page (no live-updating stream of its own), skills, money
 * exactly as received (`costText`, A7) and the total token spend.
 */
const props = defineProps<{ thread: ThreadDetailDto; runners: FleetRunnerSummary[]; projectSlug?: string; specAvailable?: boolean }>()
const emit = defineEmits<{ (event: 'open-spec'): void }>()
const { t } = useI18n()

const pendingCount = computed(() => (props.thread.pendingActions?.length ?? 0) + (props.thread.pendingApprovals?.length ?? 0))
function jumpToReview() {
  const review = document.getElementById('thread-review')
  review?.scrollIntoView({ block: 'start' })
  review?.focus({ preventScroll: true })
}

const runner = computed(() => props.runners.find(r => r.id === props.thread.runnerId) ?? null)
const skillNames = computed(() => props.thread.skills.flatMap(source => source.skills.map(skill => skill.name)))
const totalTokens = computed(() => (props.thread.tokens ? props.thread.tokens.input + props.thread.tokens.output : null))

/**
 * What the header shows where a REPO thread shows its branch: a PROJECT thread has no feature branch
 * (S5b 1a-R3) and a WORKSPACE thread has neither a branch nor a project scope, so it shows its home
 * project's name — the same label `ThreadListTable` gives a WORKSPACE row (S5b 1d, 1d2-D12).
 */
const featureLabel = computed(() => {
  if (props.thread.kind === 'PROJECT') return t('fleet.threads.kind.project')
  if (props.thread.kind === 'WORKSPACE') return props.thread.homeProject?.name ?? t('fleet.threads.kind.workspace')
  return `feat/${props.thread.feature}`
})
</script>

<template>
  <div class="space-y-2" data-testid="thread-header">
    <div class="flex flex-wrap items-center gap-2">
      <h1 class="min-w-0 text-xl font-semibold [overflow-wrap:anywhere]">{{ props.thread.title }}</h1>
      <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{{ featureLabel }}</span>
      <Button v-if="props.specAvailable" type="button" variant="outline" class="lg:hidden" data-testid="thread-spec-open" @click="emit('open-spec')">{{ t('fleet.threads.specPanel.title') }}</Button>
      <span class="rounded bg-muted px-1.5 py-0.5 text-xs">{{ props.thread.backend.kind }}<span v-if="props.thread.backend.model"> · {{ props.thread.backend.model }}</span></span>
      <Button v-if="pendingCount" class="ml-auto" size="sm" variant="outline" data-testid="thread-review-jump" @click="jumpToReview">
        {{ t('threadReview.jump', { count: pendingCount }) }}
      </Button>
    </div>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
      <span v-if="runner" class="inline-flex items-center gap-1.5">
        <span class="h-2 w-2 rounded-full" :class="runner.online ? 'bg-status-done' : 'bg-status-todo'" aria-hidden="true" />
        <span>{{ runner.name }}</span>
        <span class="text-xs">{{ t(runner.online ? 'fleet.common.online' : 'fleet.common.offline') }}</span>
      </span>
      <NuxtLink
        v-if="props.projectSlug && props.thread.ticket"
        :to="`/${props.projectSlug}/tickets/${props.thread.ticket.ref}`"
        class="text-link underline-offset-4 hover:underline"
        data-testid="thread-ticket-link"
      >{{ props.thread.ticket.ref }}</NuxtLink>
      <span class="rounded bg-muted px-1.5 py-0.5 text-xs">{{ t(`fleet.threads.session.${sessionLabel(props.thread)}`) }}</span>
      <span
        v-if="isUnmeteredThread(props.thread) && estimatedCostText(props.thread) !== null"
        class="font-mono text-xs"
        data-testid="thread-cost-estimate"
        :title="t('fleet.threads.detail.estimatedHint')"
      >{{ t('fleet.threads.detail.estimated', { amount: estimatedCostText(props.thread) }) }}</span>
      <span v-else-if="isUnmeteredThread(props.thread)" class="font-mono text-xs" :title="t('fleet.threads.detail.unmeteredHint')">{{ t('fleet.threads.detail.unmetered') }}</span>
      <span v-else class="font-mono text-xs">{{ costText(props.thread) }}</span>
      <span v-if="totalTokens !== null" class="font-mono text-xs">{{ tokenText(totalTokens) }} {{ t('fleet.threads.detail.tokens') }}</span>
      <span
        v-for="(name, index) in skillNames"
        :key="`${index}-${name}`"
        class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs"
      >{{ name }}</span>
    </div>
  </div>
</template>