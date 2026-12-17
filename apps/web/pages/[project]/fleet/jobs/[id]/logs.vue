<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { createDebouncer } from '~/lib/debounce'
import { focusById } from '~/lib/focus-target'
import { startLogDownload } from '~/lib/fleet-log-download'
import { entriesQuery, hasActiveFilter, isSearchTruncated, logViewQuery, parseLogViewQuery, type LogFilters, type LogViewParams } from '~/lib/fleet-log-query'
import { LOG_STREAMS, type FleetJobLogListDto, type LogStream } from '~/lib/fleet-log-types'
import { createLogViewer, type LogViewer, type LogViewerState } from '~/lib/fleet-log-viewer'
import { emptyLogState, formatBytes, isNearBottom, logIsEmpty, logNotices } from '~/lib/fleet-log-view'
import { codeLabel } from '~/lib/fleet-i18n'
import { isActiveJobState, isTerminalJobState } from '~/lib/fleet-jobs'
import { jobFeatureLabel } from '~/lib/fleet-job-labels'
import type { FleetJobDto } from '~/lib/fleet-types'
import FleetLogFilters from '~/components/fleet/FleetLogFilters.vue'
import FleetLogNotices from '~/components/fleet/FleetLogNotices.vue'
import FleetLogRows from '~/components/fleet/FleetLogRows.vue'

definePageMeta({ layout: 'default' })

const route = useRoute()
const router = useRouter()
const slug = route.params.project as string
const jobId = route.params.id as string
const { t, te } = useI18n()
const jobsApi = useFleetJobs(slug)
const logsApi = useFleetJobLogs(slug, jobId)

const job = ref<FleetJobDto | null>(null)
const list = ref<FleetJobLogListDto | null>(null)
const pending = ref(true)
const loadFailed = ref(false)
const state = ref<LogViewerState | null>(null)
/** D355: the attempt the open viewer reads; fixed until the user picks another (a requeue never switches it). */
const activeEpoch = ref<number | null>(null)
const scroller = ref<HTMLElement | null>(null)
let viewer: LogViewer | null = null

const params = computed<LogViewParams>(() => parseLogViewQuery(route.query as Record<string, string | string[] | null>))
const attempt = computed(() => list.value?.attempts.find((a) => a.leaseEpoch === activeEpoch.value) ?? null)
const summary = computed(() => attempt.value?.streams.find((s) => s.stream === params.value.stream) ?? null)
const view = computed(() => state.value?.view ?? null)
const filtered = computed(() => hasActiveFilter(params.value.stream, params.value.filters))
/** R3-31: a log with no bytes hides the filters and says so in plain words. */
const logEmpty = computed(() => logIsEmpty(view.value, summary.value))
const logComplete = computed(() => view.value?.complete ?? summary.value?.complete ?? false)
const jobTerminal = computed(() => job.value !== null && isTerminalJobState(job.value.state))
/** The empty-log line: a complete empty log, a job that ended with nothing received, or a job still running. */
const emptyText = computed(() => {
  if (logEmpty.value) {
    const state = emptyLogState({ complete: logComplete.value, jobTerminal: jobTerminal.value })
    if (state === 'notReceived') return t('fleet.logs.notReceived')
    if (state === 'waiting') return t('fleet.logs.waiting')
    return t('fleet.logs.empty')
  }
  return filtered.value ? t('fleet.logs.emptyFiltered') : t('fleet.logs.empty')
})
const stories = computed(() => (job.value?.stories ?? []).map((s) => s.id))
const attemptOptions = computed(() => {
  const epochs = list.value?.attempts.map((a) => a.leaseEpoch) ?? []
  const all = activeEpoch.value === null || epochs.includes(activeEpoch.value) ? epochs : [activeEpoch.value, ...epochs]
  return all.map((epoch) => ({ value: String(epoch), label: t('fleet.logs.attemptOption', { epoch }) }))
})
const notices = computed(() => logNotices({
  summary: summary.value,
  legacySampled: attempt.value?.legacySampled ?? false,
  view: view.value,
  jobTerminal: job.value !== null && isTerminalJobState(job.value.state),
  expired: state.value?.expired ?? false,
}))
const downloadHref = computed(() => (activeEpoch.value !== null && summary.value && !summary.value.expired && summary.value.sizeBytes > 0
  && state.value?.expired !== true
  ? logsApi.downloadHref(params.value.stream, activeEpoch.value)
  : null))
const timelineHref = `/${slug}/fleet/jobs/${jobId}#timeline`
/** 08-02: the newest attempt of the job, so an older one is never announced as a live stream. */
const latestEpoch = computed(() => list.value?.attempts[0]?.leaseEpoch ?? job.value?.leaseEpoch ?? null)
const viewingLatestAttempt = computed(() => activeEpoch.value === null || latestEpoch.value === null || activeEpoch.value === latestEpoch.value)
/** 08-02: a log that has ended — a finished job, or an attempt a newer one replaced — is Completed, not Following. */
const logFinished = computed(() => jobTerminal.value || !viewingLatestAttempt.value)
/**
 * 08-06: the raw search the filters last submitted. The URL carries the cut value, so the shortening is remembered
 * here instead of being read back from a query that no longer holds it.
 */
const typedSearch = ref('')
const rawSearchQuery = computed(() => {
  const q = (route.query as Record<string, string | string[] | null>).q
  return Array.isArray(q) ? q[0] ?? '' : q ?? ''
})
const searchTruncated = computed(() => isSearchTruncated(typedSearch.value) || isSearchTruncated(rawSearchQuery.value))
/** K17: a refused session probe's message, shown beside the Download control. */
const downloadError = ref<string | null>(null)
let downloadAttempt = 0

/**
 * K17: the anchor's `href` and `download` stay, so copy-link and middle-click still work, but the left click renews the
 * session first — the browser's own request for the file never passes through `$api`, so an expired access cookie
 * would answer 401. `logsApi.list()` is the probe: one `$api` GET, which refreshes and retries once on a 401 (M22).
 */
async function onDownload(event: MouseEvent): Promise<void> {
  event.preventDefault()
  const href = downloadHref.value
  if (!href) return
  downloadError.value = null
  downloadAttempt += 1
  const attempt = downloadAttempt
  try {
    await startLogDownload(href, {
      probe: () => logsApi.list(),
      open: (target) => {
        const link = document.createElement('a')
        link.href = target
        link.setAttribute('download', '')
        link.click()
      },
    })
  }
  catch (err) {
    if (downloadAttempt === attempt) downloadError.value = extractApiError(err)
  }
}

/** Final review #2 (D355): a tab or filter change keeps the attempt being read, even after a requeue reorders the list. */
function navigate(next: LogViewParams): void {
  const query = logViewQuery({ ...next, epoch: next.epoch ?? activeEpoch.value })
  // 08-06: the URL carries what the request will, so a pasted search over the cap is cut once and not silently.
  void router.replace({ query: logViewQuery(parseLogViewQuery(query)) })
}

/**
 * 08-06: a deep link is cut once on load, exactly as a pasted search is, so the address bar, the field
 * and the request say the same thing from the first render. The raw value that was typed is remembered
 * first: cutting the URL would otherwise lose the evidence that the search was shortened, and with it
 * the notice that says so.
 */
function canonicaliseQuery(): void {
  const raw = rawSearchQuery.value
  if (isSearchTruncated(raw)) typedSearch.value = raw
  const canonical = logViewQuery(params.value)
  const current = route.query as Record<string, string | string[] | null | undefined>
  const differs = [...new Set([...Object.keys(canonical), ...Object.keys(current)])].some((key) => {
    const value = current[key]
    const rawValue = Array.isArray(value) ? value[0] ?? '' : value ?? ''
    return rawValue !== (canonical[key] ?? '')
  })
  if (differs) void router.replace({ query: canonical })
}
const selectStream = (stream: LogStream): void => navigate({ ...params.value, stream })
const selectAttempt = (value: string): void => navigate({ ...params.value, epoch: Number(value) })
function updateFilters(filters: LogFilters): void {
  // 08-06: another field's change carries the search the URL already cut, so only a new search replaces what was
  // typed — otherwise the cap notice would vanish while the shortened search is still the one in effect.
  if (filters.q !== params.value.filters.q) typedSearch.value = filters.q
  navigate({ ...params.value, filters })
}

/** 08-07: one tab stop, ArrowLeft/ArrowRight moving along the stream tabs, focus following the selection. */
function onStreamKeydown(event: KeyboardEvent, stream: LogStream): void {
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
  event.preventDefault()
  const index = LOG_STREAMS.indexOf(stream)
  const step = event.key === 'ArrowRight' ? 1 : -1
  const next = LOG_STREAMS[(index + step + LOG_STREAMS.length) % LOG_STREAMS.length]
  selectStream(next)
  void nextTick(() => { focusById(`fleet-log-tab-${next}`) })
}

async function scrollToEnd(): Promise<void> {
  await nextTick()
  const el = scroller.value
  if (el) el.scrollTop = el.scrollHeight
}

/** The stream and attempt an open viewer reads; a filter change keeps it, a new stream or attempt does not. */
let viewerKey: string | null = null
/** 08-02: whether the operator wants following; a filter change rebuilds the viewer and must not undo a pause. */
let followPreference = false
/** What the open viewer reads: a route change that leaves this alone is not a re-read. */
let viewerSignature: string | null = null
const readSignature = computed(() => JSON.stringify([params.value.stream, params.value.epoch, params.value.filters]))

/** One viewer per (stream, attempt, filters): a change disposes the old one, so its late answers are dropped. */
function startViewer(): void {
  const current = job.value
  if (!current) return
  // 08-06: cutting the URL on load rewrites `fullPath` without changing what is read, so it opens no second viewer.
  if (viewer !== null && viewerSignature === readSignature.value) return
  viewerSignature = readSignature.value
  viewer?.dispose()
  const p = params.value
  const epoch = p.epoch ?? list.value?.attempts[0]?.leaseEpoch ?? current.leaseEpoch
  activeEpoch.value = epoch
  const key = `${p.stream}:${String(epoch)}`
  if (key !== viewerKey) {
    viewerKey = key
    followPreference = isActiveJobState(current.state)
  }
  state.value = null
  const next = createLogViewer({
    fetchPage: (page) => logsApi.entries(p.stream, entriesQuery(p, epoch, page)),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms) }),
    filtered: hasActiveFilter(p.stream, p.filters),
    onChange: (s) => {
      state.value = s
      followPreference = s.follow
      if (s.follow) void scrollToEnd()
    },
    describeError: extractApiError,
  }, { follow: followPreference })
  viewer = next
  void next.open()
}

function onScroll(): void {
  const el = scroller.value
  if (el && state.value?.follow && !isNearBottom(el)) viewer?.setFollow(false)
}

async function loadList(): Promise<void> {
  list.value = await logsApi.list()
}

async function load(): Promise<void> {
  pending.value = true
  try {
    const [loadedJob] = await Promise.all([jobsApi.get(jobId), loadList()])
    job.value = loadedJob
    loadFailed.value = false
    startViewer()
  }
  catch {
    loadFailed.value = true
  }
  finally {
    pending.value = false
  }
}

onMounted(() => {
  canonicaliseQuery()
  void load()
})
watch(() => route.fullPath, () => {
  downloadAttempt += 1
  downloadError.value = null
  if (job.value) startViewer()
})

/** Live (spec §4.1): never flips `pending`; a failure waits for the next event. */
const jobReload = createDebouncer(() => { void jobsApi.get(jobId).then((j) => { job.value = j }).catch(() => undefined) }, 300)
const listReload = createDebouncer(() => { void loadList().catch(() => undefined) }, 300)
onBeforeUnmount(() => {
  viewer?.dispose()
  jobReload.cancel()
  listReload.cancel()
})
useProjectEvents(slug, {
  onFleetLog: (event) => {
    if (event.jobId !== jobId) return
    if (event.leaseEpoch === activeEpoch.value && event.stream === params.value.stream) void viewer?.onGrowth()
    const known = list.value?.attempts.some((a) => a.leaseEpoch === event.leaseEpoch && a.streams.some((s) => s.stream === event.stream)) ?? false
    if (event.complete || !known) listReload.trigger()
  },
  onFleetJob: (event) => {
    if (event.jobId === jobId) jobReload.trigger()
  },
  onResync: () => {
    jobReload.trigger()
    listReload.trigger()
    void viewer?.onGrowth()
  },
})
</script>

<template>
  <div class="space-y-4">
    <LoadingState v-if="pending" />
    <ErrorState v-else-if="loadFailed || !job" @retry="load()" />
    <template v-else>
      <PageHeader :title="t('fleet.logs.title')" :subtitle="`${jobFeatureLabel(job, t)} | ${codeLabel(t, te, 'fleet.command', job.command)}`">
        <template #actions>
          <span v-if="downloadError" class="text-sm text-status-rejected" data-testid="fleet-log-download-error">{{ downloadError }}</span>
          <span v-if="downloadHref && filtered" class="text-sm text-muted-foreground" data-testid="fleet-log-download-scope">{{ t('fleet.logs.downloadScope') }}</span>
          <a
            v-if="downloadHref"
            :href="downloadHref"
            download
            class="inline-flex h-9 items-center rounded-md border border-input px-3 text-sm hover:bg-muted"
            data-testid="fleet-log-download"
            @click="onDownload"
          >{{ filtered ? t('fleet.logs.downloadFull') : t('fleet.logs.download') }}</a>
          <NuxtLink :to="`/${slug}/fleet/jobs/${jobId}`" class="inline-flex h-9 items-center px-3 text-sm text-link underline-offset-4 hover:underline" data-testid="fleet-log-back">
            {{ t('fleet.logs.back') }}
          </NuxtLink>
        </template>
      </PageHeader>

      <div class="flex flex-wrap items-center gap-3">
        <div class="flex gap-1" role="tablist">
          <Button
            v-for="stream in LOG_STREAMS"
            :id="`fleet-log-tab-${stream}`"
            :key="stream"
            role="tab"
            size="sm"
            :variant="stream === params.stream ? 'default' : 'outline'"
            :aria-selected="stream === params.stream"
            :tabindex="stream === params.stream ? 0 : -1"
            :data-testid="`fleet-log-tab-${stream}`"
            @keydown="onStreamKeydown($event, stream)"
            @click="selectStream(stream)"
          >
            {{ t(`fleet.logs.streams.${stream}`) }}
          </Button>
        </div>
        <label v-if="attemptOptions.length > 1" class="flex items-center gap-2 text-sm">
          <span class="text-muted-foreground">{{ t('fleet.logs.attempt') }}</span>
          <FleetNativeSelect :model-value="String(activeEpoch)" :options="attemptOptions" testid="fleet-log-attempt" @update:model-value="selectAttempt($event)" />
        </label>
      </div>

      <FleetLogFilters v-if="!logEmpty" :stream="params.stream" :filters="params.filters" :stories="stories" :search-truncated="searchTruncated" @update="updateFilters($event)" />
      <FleetLogNotices :notices="notices" :timeline-href="timelineHref" :truncated-at="view?.size ?? summary?.sizeBytes ?? 0" />

      <p v-if="state?.rateLimited" class="text-sm text-muted-foreground" data-testid="fleet-log-rate-limited">{{ t('fleet.logs.rateLimited') }}</p>
      <div v-if="state?.error" class="flex items-center gap-2 text-sm text-status-rejected">
        <p role="alert" data-testid="fleet-log-error">{{ state.error }}</p>
        <Button variant="outline" size="sm" data-testid="fleet-log-retry" @click="viewer?.jumpToLatest()">{{ t('common.retry') }}</Button>
      </div>

      <section v-if="!state?.expired" class="rounded-md border border-border">
        <div class="flex items-center justify-end gap-2 border-b border-border px-2 py-1 text-xs">
          <span v-if="state?.follow && !state?.error && logFinished" class="text-muted-foreground" data-testid="fleet-log-completed">{{ t('fleet.logs.completed') }}</span>
          <span v-else-if="state?.follow && !state?.error" class="text-muted-foreground" data-testid="fleet-log-following">{{ t('fleet.logs.following') }}</span>
          <Button v-else variant="ghost" size="sm" :disabled="state?.loading" data-testid="fleet-log-jump" @click="viewer?.jumpToLatest()">
            {{ t('fleet.logs.jumpToLatest') }}
          </Button>
        </div>
        <div ref="scroller" class="max-h-[calc(100dvh-16rem)] overflow-auto" data-testid="fleet-log-scroller" @scroll="onScroll()">
          <div v-if="view && !view.atStart" class="p-2">
            <Button variant="outline" size="sm" :disabled="state?.loading" data-testid="fleet-log-earlier" @click="viewer?.loadEarlier()">{{ t('fleet.logs.loadEarlier') }}</Button>
          </div>
          <p v-if="view?.searching?.direction === 'backward'" class="flex flex-wrap items-center gap-2 p-2 text-sm text-muted-foreground" data-testid="fleet-log-searching">
            {{ t('fleet.logs.searching.backward', { scanned: formatBytes(view.searching.scannedFrom), size: formatBytes(view.size) }) }}
            <Button variant="outline" size="sm" :disabled="state?.loading" data-testid="fleet-log-keep-searching" @click="viewer?.keepSearching()">{{ t('fleet.logs.searching.keep') }}</Button>
          </p>
          <FleetLogRows v-if="view" :stream="params.stream" :rows="view.rows" />
          <p v-if="view && view.rows.length === 0 && !view.searching" class="p-4 text-sm text-muted-foreground" data-testid="fleet-log-empty">
            {{ emptyText }}
          </p>
          <p v-if="view?.searching?.direction === 'forward'" class="flex flex-wrap items-center gap-2 p-2 text-sm text-muted-foreground" data-testid="fleet-log-searching">
            {{ t('fleet.logs.searching.forward', { scanned: formatBytes(view.searching.scannedTo), size: formatBytes(view.size) }) }}
            <Button variant="outline" size="sm" :disabled="state?.loading" data-testid="fleet-log-keep-searching" @click="viewer?.keepSearching()">{{ t('fleet.logs.searching.keep') }}</Button>
          </p>
          <div v-else-if="view && !view.atEnd && !state?.follow" class="p-2">
            <Button variant="outline" size="sm" :disabled="state?.loading" data-testid="fleet-log-more" @click="viewer?.loadMore()">{{ t('fleet.logs.loadMore') }}</Button>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>
