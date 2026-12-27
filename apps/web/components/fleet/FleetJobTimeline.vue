<script setup lang="ts">
import { computed } from 'vue'
import { useLocalDates } from '~/lib/local-dates'
import { codeLabel } from '~/lib/fleet-i18n'
import { jobReasonKey, noticeText } from '~/lib/fleet-job-reasons'
import type { TimelineEntry } from '~/lib/fleet-jobs'
import { groupTimelineEvents } from '~/lib/fleet-timeline'
import type { FleetJobEventDto } from '~/lib/fleet-types'

const props = withDefaults(defineProps<{
  events: FleetJobEventDto[]
  hasMore: boolean
  loading: boolean
  /**
   * US-005: the event read failed (07-05). The timeline is presentational — the page owns the read
   * and hands its failure down, so a failed read never reads as "No events yet".
   */
  error?: boolean
  /** S2a §4.2: attempts with stored log streams, latest first; each gets a "Full log" row. */
  logAttempts?: readonly number[]
  logsHref?: string
}>(), { error: false, logAttempts: () => [], logsHref: '' })
const emit = defineEmits<{ loadMore: []; retry: [] }>()
const i18n = useI18n()
const { t, te } = i18n
const dates = useLocalDates(i18n)

const stateLabel = (code: string): string => codeLabel(t, te, 'fleet.state', code)

function describe(entry: TimelineEntry, count: number): string {
  switch (entry.kind) {
    case 'transition':
      // Only server rows reach here (groupTimelineEvents drops the runner's own); the one without `from` is the dispatch.
      return entry.from
        ? t('fleet.jobs.timeline.transition', { from: stateLabel(entry.from), to: stateLabel(entry.to) })
        : t('fleet.jobs.timeline.queued')
    case 'snapshot':
      if (entry.parts.length > 0) return t('fleet.jobs.timeline.snapshot', { detail: entry.parts.join(' | ') })
      return count > 1 ? t('fleet.jobs.timeline.snapshotRepeated', { count }) : t('fleet.jobs.timeline.snapshotEmpty')
    case 'lifecycle':
      return t('fleet.jobs.timeline.lifecycle', { level: entry.level, message: noticeText(t, entry.message) })
    case 'log':
      return t('fleet.jobs.timeline.log', { text: entry.text })
    case 'approval':
      return t('fleet.jobs.timeline.approval', { command: entry.command })
    default:
      return t('fleet.jobs.timeline.unknown', { type: entry.type })
  }
}

/**
 * R3-30: steps are numbered by display position, so the stored seq (which skips the runner rows that are
 * dropped) never shows as a gap. An internal reason shows plain copy, with the raw reason kept beneath it.
 */
const rows = computed(() => groupTimelineEvents(props.events).map((group, index) => {
  const reason = group.entry.kind === 'transition' ? group.entry.reason : null
  const key = jobReasonKey(reason)
  return {
    id: group.id,
    step: index + 1,
    at: dates.dateTime(group.createdAt),
    /** R3-30: a folded row ends at its last event's time. */
    until: group.count > 1 ? dates.dateTime(group.lastAt) : null,
    text: describe(group.entry, group.count),
    reason: key ? t(key) : reason,
    rawReason: key ? reason : null,
  }
}))
</script>

<template>
  <section id="timeline" class="space-y-3" data-testid="fleet-job-timeline">
    <h2 class="text-lg font-semibold">{{ t('fleet.jobs.timeline.title') }}</h2>
    <ul v-if="logsHref && logAttempts.length > 0" class="space-y-1 text-sm">
      <li v-for="epoch in logAttempts" :key="epoch">
        <NuxtLink :to="{ path: logsHref, query: { epoch: String(epoch) } }" class="text-link underline-offset-4 hover:underline" data-testid="fleet-job-timeline-logs">
          {{ t('fleet.jobs.timeline.logs', { epoch }) }} &rarr;
        </NuxtLink>
      </li>
    </ul>
    <!-- US-005: the empty copy belongs to a successful read only, never to a failed one. -->
    <p v-if="rows.length === 0 && !loading && !error" class="text-sm text-muted-foreground" data-testid="fleet-job-timeline-empty">{{ t('fleet.jobs.timeline.empty') }}</p>
    <ol class="space-y-2">
      <li v-for="row in rows" :key="row.id" class="flex flex-col gap-1 text-sm sm:flex-row sm:gap-3" data-testid="fleet-job-event">
        <div class="flex w-full shrink-0 gap-3 sm:w-auto">
          <span class="w-10 shrink-0 text-right text-muted-foreground" data-testid="fleet-job-event-step">{{ row.step }}</span>
          <span class="w-44 shrink-0 text-muted-foreground" data-testid="fleet-job-event-time">{{ row.at }}<template v-if="row.until"> &ndash; {{ row.until }}</template></span>
        </div>
        <span class="w-full break-all sm:w-auto">
          {{ row.text }}
          <span v-if="row.reason" class="text-muted-foreground"> - {{ row.reason }}</span>
          <span v-if="row.rawReason" class="block text-xs text-muted-foreground" data-testid="fleet-job-event-raw-reason">{{ row.rawReason }}</span>
        </span>
      </li>
    </ol>
    <!-- US-005: below the rows that were already read, and it stays until a read succeeds. -->
    <div
      v-if="error"
      class="flex flex-wrap items-center gap-3 rounded-md border border-status-rejected/40 bg-status-rejected/10 px-3 py-2 text-sm"
      role="alert"
      data-testid="fleet-job-timeline-error"
    >
      <span class="text-status-rejected">{{ t('common.loadFailed') }}</span>
      <Button variant="outline" size="sm" :disabled="loading" data-testid="fleet-job-timeline-retry" @click="emit('retry')">
        {{ t('common.retry') }}
      </Button>
    </div>
    <Button v-if="hasMore && !error" variant="outline" size="sm" :disabled="loading" data-testid="fleet-job-events-more" @click="emit('loadMore')">
      {{ t('fleet.jobs.timeline.loadMore') }}
    </Button>
  </section>
</template>
