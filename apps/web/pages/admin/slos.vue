<script setup lang="ts">
import { computed } from 'vue'
import { Activity } from 'lucide-vue-next'
import { ApiError, extractApiError } from '~/composables/useApi'
import { dateRangeError } from '~/lib/date-range'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
const toast = useAppToast()
const { $api } = useApi()

type SloUnit = 'ms' | 'percent' | 'queries' | 'incidents' | 'itemsPerDay'

interface SloMetric {
  label: string
  value: number
  /** The value with its unit, ready to show. */
  display: string
  hint?: string
  target?: string
  outcome?: 'met' | 'missed' | 'noData' | 'noTarget'
}

type SloTranslate = (key: string, named?: Record<string, unknown>) => string

interface SloResponse {
  retrievalLatency: {
    p50: number
    p95: number
    p99: number
    sampleCount: number
  }
  staleHitRate: number
  provenanceCoverage: number
  leakageIncidents: number
  memoryGrowthRate: number
  targets?: {
    retrievalLatencyP95MaxMs: number
    staleHitRateMax: number
    provenanceCoverageMin: number
    leakageIncidentsMax: number
  }
}

/** A rate arrives as a 0-1 fraction and reads as a percentage with one decimal at most. */
function formatSloValue(value: number, unit: SloUnit, t: SloTranslate): string {
  switch (unit) {
    case 'ms':
      return `${value} ms`
    case 'percent':
      return `${Math.round(value * 1000) / 10}%`
    case 'queries':
      return `${value} ${t('slos.units.queries')}`
    case 'incidents':
      return `${value} ${t('slos.units.incidents')}`
    case 'itemsPerDay':
      return `${value} ${t('slos.units.itemsPerDay')}`
  }
}

function flattenSloMetrics(response: SloResponse, t: SloTranslate): SloMetric[] {
  const lat = response.retrievalLatency ?? { p50: 0, p95: 0, p99: 0, sampleCount: 0 }
  // A percentile over no queries is 0 by the API's convention, so the card says there is no data.
  const latencyHint = lat.sampleCount === 0
    ? t('slos.hint.noSamples')
    : t('slos.hint.samples', { count: lat.sampleCount })
  const metric = (label: string, value: number, unit: SloUnit, hint?: string, target?: number, meetsTarget?: boolean, showNoTarget = false): SloMetric => ({
    label, value, display: formatSloValue(value, unit, t),
    ...(hint === undefined ? {} : { hint }),
    ...(target === undefined ? {} : {
      target: formatSloValue(target, unit, t),
      outcome: lat.sampleCount === 0 ? 'noData' : meetsTarget ? 'met' : 'missed',
    }),
    ...(showNoTarget ? { outcome: 'noTarget' as const } : {}),
  })
  const targets = response.targets
  return [
    metric(t('slos.metrics.retrievalLatencyP50'), lat.p50, 'ms', latencyHint),
    metric(t('slos.metrics.retrievalLatencyP95'), lat.p95, 'ms', latencyHint, targets?.retrievalLatencyP95MaxMs, targets !== undefined && lat.p95 < targets.retrievalLatencyP95MaxMs),
    metric(t('slos.metrics.retrievalLatencyP99'), lat.p99, 'ms', latencyHint),
    metric(t('slos.metrics.retrievalLatencySamples'), lat.sampleCount, 'queries'),
    metric(t('slos.metrics.staleHitRate'), response.staleHitRate, 'percent', undefined, targets?.staleHitRateMax, targets !== undefined && response.staleHitRate < targets.staleHitRateMax),
    metric(t('slos.metrics.provenanceCoverage'), response.provenanceCoverage, 'percent', undefined, targets?.provenanceCoverageMin, targets !== undefined && response.provenanceCoverage >= targets.provenanceCoverageMin),
    metric(t('slos.metrics.leakageIncidents'), response.leakageIncidents, 'incidents', undefined, targets?.leakageIncidentsMax, targets !== undefined && response.leakageIncidents <= targets.leakageIncidentsMax),
    metric(t('slos.metrics.memoryGrowthRate'), response.memoryGrowthRate, 'itemsPerDay', undefined, undefined, undefined, true),
  ]
}

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}

function defaultWindow(): { from: string; to: string } {
  const now = new Date()
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
  return { from: toIsoDate(thirtyDaysAgo), to: toIsoDate(now) }
}

const initialWindow = defaultWindow()
const from = ref(initialWindow.from)
const to = ref(initialWindow.to)

const metrics = ref<SloMetric[]>([])
const pending = ref(false)
const adminOnly = ref(false)
let latestRequestId = 0

const dateError = computed(() => dateRangeError(from.value, to.value))

async function reload() {
  if (dateError.value) return
  const requestId = ++latestRequestId
  pending.value = true
  adminOnly.value = false
  metrics.value = []
  try {
    const response = await $api.get<SloResponse>('/admin/slos', {
      query: { from: from.value, to: to.value },
    })
    if (requestId !== latestRequestId) return
    metrics.value = flattenSloMetrics(response, t)
  }
  catch (err: unknown) {
    if (requestId !== latestRequestId) return
    if (err instanceof ApiError && (err.status === 403 || err.code === 40003 || err.code === 403)) {
      adminOnly.value = true
      return
    }
    toast.error(extractApiError(err))
  }
  finally {
    if (requestId === latestRequestId) {
      pending.value = false
    }
  }
}

onMounted(reload)
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('slos.title')">
      <template #icon>
        <Activity class="h-5 w-5" />
      </template>
    </PageHeader>

    <div class="flex flex-wrap items-end gap-3">
      <div class="flex flex-col gap-1">
        <label for="slo-window-from" class="text-xs font-medium text-muted-foreground">{{ t('slos.window.from') }}</label>
        <input
          id="slo-window-from"
          v-model="from"
          type="date"
          class="rounded-md border border-border bg-background px-2 py-1 text-sm"
          :aria-invalid="dateError ? 'true' : undefined"
          aria-describedby="slo-date-error"
          @change="reload"
        >
      </div>
      <div class="flex flex-col gap-1">
        <label for="slo-window-to" class="text-xs font-medium text-muted-foreground">{{ t('slos.window.to') }}</label>
        <input
          id="slo-window-to"
          v-model="to"
          type="date"
          class="rounded-md border border-border bg-background px-2 py-1 text-sm"
          :aria-invalid="dateError ? 'true' : undefined"
          aria-describedby="slo-date-error"
          @change="reload"
        >
      </div>
    </div>
    <p v-if="dateError" id="slo-date-error" role="alert" class="text-xs text-status-rejected">{{ t('common.dateRange.reversed') }}</p>

    <LoadingState v-if="pending" />

    <div
      v-else-if="adminOnly"
      class="rounded-lg border border-dashed border-border py-16 text-center"
    >
      <p class="text-sm font-medium text-muted-foreground">{{ t('slos.adminOnly') }}</p>
    </div>

    <div v-else-if="metrics.length === 0" class="rounded-lg border border-dashed border-border py-16 text-center">
      <p class="text-sm font-medium text-muted-foreground">{{ t('slos.empty') }}</p>
    </div>

    <div v-else class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <div
        v-for="metric in metrics"
        :key="metric.label"
        class="rounded-lg border border-border bg-background p-4"
        data-testid="slo-metric-card"
      >
        <p class="text-xs font-medium text-muted-foreground">{{ metric.label }}</p>
        <p class="mt-2 text-2xl font-semibold text-foreground">{{ metric.display }}</p>
        <p v-if="metric.target" class="mt-1 text-xs text-muted-foreground">{{ t('slos.target') }}: {{ metric.target }}</p>
        <p v-if="metric.outcome" class="mt-1 text-xs font-medium" :data-outcome="metric.outcome">
          {{ t(`slos.outcome.${metric.outcome}`) }}
        </p>
        <p v-if="metric.hint" class="mt-1 text-xs text-muted-foreground">{{ metric.hint }}</p>
      </div>
    </div>
  </div>
</template>
