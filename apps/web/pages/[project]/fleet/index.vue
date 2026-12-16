<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { focusById } from '~/lib/focus-target'
import { createDebouncer } from '~/lib/debounce'
import { codeLabel } from '~/lib/fleet-i18n'
import { ageParts } from '~/lib/fleet-age'
import { formatUsd, isActiveJobState, runningFirstJobs } from '~/lib/fleet-jobs'
import { jobFeatureLabel, jobRequesterLabel } from '~/lib/fleet-job-labels'
import { FLEET_JOB_STATES } from '~/lib/project-event-stream'
import FleetRunInspector from '~/components/fleet/FleetRunInspector.vue'
import type { FleetJobDto } from '~/lib/fleet-types'
import { useLocalDates } from '~/lib/local-dates'
import { repoChoices } from '~/lib/fleet-repo-choices'
import { fleetJobsRouteQuery, parseFleetJobsRoute, type FleetJobsRoute } from '~/lib/fleet-jobs-route'
import FleetJobStateBadge from '~/components/fleet/FleetJobStateBadge.vue'
import RepoConfigList from '~/components/fleet/config/RepoConfigList.vue'

definePageMeta({ layout: 'default' })

const route = useRoute()
// A page mounted by a spec that does not register a router has no writes to make; `route.query` may
// also be absent there, so both are read through the guards below instead of being destructured.
const router = typeof useRouter === 'function' ? useRouter() : null
const slug = route.params.project as string
const i18n = useI18n()
const { t, te } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const jobsApi = useFleetJobs(slug)
const options = useFleetDispatchOptions(slug)
const people = useProjectMemberNames(slug)
// Permissions P1 US-008: the dispatch button follows the key the dispatch route requires.
const { permissions } = useProjectPermissions(slug)
const canDispatch = computed(() => permissions.value.has('fleet.job.dispatch'))

/** Radix Select items cannot have an empty value, so "no filter" is a sentinel. */
const ALL = '__all__'
const defaults = { state: ALL, repoId: ALL, runnerId: ALL, requestedById: ALL, linked: ALL }

/**
 * US-010 (06-04): the state filter and the page live in the URL, so a reload, a shared link and
 * browser Back/forward restore the run history a reader left. `filters` and `page` stay the one
 * source of truth the controls write; the route only carries them there and back.
 */
function routeQuery(): Record<string, unknown> {
  return (route.query ?? {}) as Record<string, unknown>
}

/** The list state the controls ask for: what the URL must say. */
function askedRoute(): FleetJobsRoute {
  return { state: filters.state === ALL ? undefined : filters.state, page: page.value }
}

/** The list state the URL currently names; an unknown value reads as unfiltered page 1. */
function urlRoute(): FleetJobsRoute {
  return parseFleetJobsRoute(routeQuery())
}

function routeKey(value: FleetJobsRoute): string {
  return JSON.stringify([value.state ?? '', value.page])
}

/** The query without this page's own `state` and `page`, so a write never drops another parameter. */
function otherQuery(): Record<string, string> {
  const query: Record<string, string> = {}
  for (const [key, value] of Object.entries(routeQuery())) {
    if (key === 'state' || key === 'page') continue
    if (typeof value === 'string' && value.length > 0) query[key] = value
  }
  return query
}

/**
 * Write the asked state to the URL — only when the URL does not carry it already, so a filter that
 * stays out of the URL (or an echo of our own `replace`) never costs a navigation.
 */
function writeRoute(): void {
  const asked = askedRoute()
  if (routeKey(asked) === routeKey(urlRoute())) return
  void router?.replace({ query: { ...otherQuery(), ...fleetJobsRouteQuery(asked) } })
}

const firstRoute = parseFleetJobsRoute(routeQuery())
const filters = reactive({ ...defaults, state: firstRoute.state ?? ALL })
/**
 * The filters as they stood the last time a control or the URL had been accounted for. A `filters`
 * change that leaves this snapshot untouched came from the URL (an adoption, which loads itself) or
 * from an already-handled control, so the watcher below must not load it a second time.
 */
let settledFilters = JSON.stringify(filters)
const filtered = computed(() => Object.values(filters).some(value => value !== ALL))
const expanded = ref<string | null>(null)
const now = ref(new Date())
let timer: ReturnType<typeof setInterval> | undefined

function elapsed(job: FleetJobDto): string {
  const end = job.finishedAt ? new Date(job.finishedAt) : isActiveJobState(job.state) ? now.value : null
  if (!end || !Number.isFinite(end.getTime())) return '—'
  const age = ageParts(job.startedAt, end)
  return age ? t(`fleet.common.duration.${age.unit}`, { n: age.n }) : '—'
}

function clearFilters() {
  Object.assign(filters, defaults)
  // US-004: Clear filters removes its own control, so the results heading takes the focus.
  void nextTick(() => { focusById('fleet-jobs-results-heading') })
}

const group = computed(() => filters.state === 'active' || filters.state === 'attention' ? filters.state : undefined)
const linked = computed(() => {
  const value = filters.linked
  return value === 'thread' || value === 'ticket' || value === 'schedule' ? value : undefined
})
const page = ref(firstRoute.page)
const pending = ref(true)
const loadFailed = ref(false)
/**
 * US-005 / finding 06-05: the ISO time of the newest successful read, and the time the rows on
 * screen were last known current when a background refresh then failed.
 */
const refreshedAt = ref<string | null>(null)
const staleAt = ref<string | null>(null)
let latestReloadId = 0

const pick = (value: string): string | undefined => (value === ALL ? undefined : value)

async function reload(): Promise<void> {
  const reloadId = ++latestReloadId
  try {
    const accepted = await jobsApi.load({
      state: group.value ? undefined : pick(filters.state),
      group: group.value,
      linked: linked.value,
      repoId: pick(filters.repoId),
      runnerId: pick(filters.runnerId),
      requestedById: pick(filters.requestedById),
      page: page.value,
    })
    if (!accepted || reloadId !== latestReloadId) return
    if (page.value > 1 && !jobsApi.jobs.value.length) {
      // The asked page holds nothing (a live change emptied it): fall back to page 1 and say so in
      // the URL, so a reload does not ask for the empty page again.
      page.value = 1
      writeRoute()
      return reload()
    }
    if (!jobsApi.jobs.value.some(job => job.id === expanded.value)) expanded.value = null
    loadFailed.value = false
    // The newest answer is current again: nothing stale is left to name.
    staleAt.value = null
    refreshedAt.value = new Date().toISOString()
  }
  catch (err: unknown) {
    if (reloadId !== latestReloadId) return
    // A background refresh of rows that are already listed keeps them on screen and says how old
    // they are, with a Retry. A first or user-initiated load (pending) still reports the error state.
    const background = !pending.value && jobsApi.jobs.value.length > 0
    staleAt.value = background ? (refreshedAt.value ?? staleAt.value) : null
    loadFailed.value = loadFailed.value || pending.value || jobsApi.jobs.value.length === 0
    toast.error(extractApiError(err))
  }
  finally {
    if (reloadId === latestReloadId) pending.value = false
  }
}

onMounted(() => {
  timer = setInterval(() => { now.value = new Date() }, 1000)
  void reload()
  // Names are cosmetic: a failure leaves ids on screen.
  void options.load().catch(() => undefined)
  void people.load().catch(() => undefined)
})

onBeforeUnmount(() => clearInterval(timer))

/**
 * A control's filter change starts at page 1 and writes the URL. An adopted URL has already been
 * loaded by `adoptRoute`, so its own filter write is recognised by the snapshot and does not reset
 * the restored page or ask for the rows twice.
 */
watch(filters, () => {
  if (JSON.stringify(filters) === settledFilters) return
  goTo(1)
})

/** Back/forward: adopt the URL's state and page and load them, instead of keeping the local list. */
function adoptRoute(): void {
  const url = urlRoute()
  if (routeKey(url) === routeKey(askedRoute())) return
  page.value = url.page
  filters.state = url.state ?? ALL
  // Recorded before the batched watcher runs: this write is the URL's, not a control's.
  settledFilters = JSON.stringify(filters)
  pending.value = true
  void reload()
}

watch(() => routeKey(urlRoute()), () => { adoptRoute() })

function goTo(next: number, focusResults = false): void {
  expanded.value = null
  pending.value = true
  page.value = next
  writeRoute()
  settledFilters = JSON.stringify(filters)
  void reload()
  // US-004: a pager click removes the control it landed on; the results heading names where the reader is.
  if (focusResults) void nextTick(() => { focusById('fleet-jobs-results-heading') })
}

// Live: any fleet job notice of this project refreshes the visible page, debounced (S1 spec §1).
const banner = ref<{ refresh: () => Promise<void> } | null>(null)
const liveReload = createDebouncer(() => { void reload(); void banner.value?.refresh() }, 300)
onBeforeUnmount(() => liveReload.cancel())
useProjectEvents(slug, {
  onFleetJob: () => liveReload.trigger(),
  // P3b US-007: engine requests reload the page (and the banner's links) too.
  onApprovalRequest: () => liveReload.trigger(),
  onResync: () => liveReload.trigger(),
})

const stateLabel = (state: string): string => codeLabel(t, te, 'fleet.state', state)

const stateChips = computed(() => [
  { value: ALL, label: t('fleet.jobs.history.all') },
  { value: 'active', label: t('fleet.jobs.history.active') },
  { value: 'attention', label: t('fleet.jobs.history.attention') },
  ...['FAILED', 'COMPLETED'].map(value => ({ value, label: stateLabel(value) })),
])
const associations = ['schedule', 'thread', 'ticket']
const advanced = computed(() => [filters.repoId, filters.runnerId, filters.requestedById, filters.linked].some(v => v !== ALL)
  || !stateChips.value.some(chip => chip.value === filters.state))

const sortedJobs = computed(() => runningFirstJobs(jobsApi.jobs.value))

/** US-005: the repo filter's choices, so a name two repos share carries its host. */
const repoFilterOptions = computed(() => repoChoices(options.repos.value))
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('fleet.jobs.title')" :subtitle="t('fleet.jobs.subtitle')">
      <template #actions>
        <div class="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
          <Button variant="outline" data-testid="fleet-approvals-link" @click="navigateTo(`/${slug}/approvals`)">
            {{ t('fleet.jobs.approvals') }}
          </Button>
          <Button variant="outline" data-testid="fleet-schedules-link" @click="navigateTo(`/${slug}/fleet/schedules`)">
            {{ t('fleet.jobs.schedules') }}
          </Button>
          <Button variant="outline" data-testid="fleet-budgets-link" @click="navigateTo(`/${slug}/fleet/budgets`)">
            {{ t('fleet.jobs.budgets') }}
          </Button>
          <Button :disabled="!canDispatch" :title="canDispatch ? undefined : t('fleet.jobs.dispatchNoPermission')" data-testid="fleet-dispatch-button" @click="navigateTo(`/${slug}/fleet/dispatch`)">
            {{ t('fleet.jobs.dispatch') }}
          </Button>
        </div>
      </template>
    </PageHeader>

    <FleetBudgetBanner ref="banner" :slug="slug" :repo-name="options.repoName" />

    <div class="space-y-3">
      <div class="flex flex-wrap items-center gap-1.5" role="group" :aria-label="t('fleet.jobs.filters.state')" data-testid="fleet-filter-state">
        <button
          v-for="chip in stateChips"
          :key="chip.value"
          type="button"
          :aria-pressed="filters.state === chip.value"
          :data-testid="`fleet-filter-chip-${chip.value}`"
          :class="['h-11 sm:h-8 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors', filters.state === chip.value ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground']"
          @click="filters.state = chip.value"
        >
          {{ chip.label }}
        </button>
      </div>
      <p v-if="filters.state === 'attention'" class="text-sm text-muted-foreground">{{ t('fleet.jobs.history.attentionHint') }}</p>
      <details class="rounded-lg border bg-card px-3 open:pb-3" :open="advanced">
        <summary class="cursor-pointer py-2.5 text-sm font-medium">{{ t('fleet.jobs.history.more') }}</summary>
        <div class="mb-3 grid gap-3 sm:grid-cols-2">
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {{ t('fleet.jobs.filters.state') }}
            <select v-model="filters.state" class="h-10 rounded-md border bg-background px-2 text-sm text-foreground" data-testid="fleet-exact-state">
              <option :value="ALL">{{ t('fleet.jobs.filters.allStates') }}</option>
              <option v-for="chip in stateChips.slice(1, 3)" :key="chip.value" :value="chip.value">{{ chip.label }}</option>
              <option v-for="state in FLEET_JOB_STATES" :key="state" :value="state">{{ stateLabel(state) }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {{ t('fleet.jobs.history.linked') }}
            <select v-model="filters.linked" class="h-10 rounded-md border bg-background px-2 text-sm text-foreground" data-testid="fleet-linked">
              <option :value="ALL">{{ t('fleet.jobs.history.any') }}</option>
              <option v-for="kind in associations" :key="kind" :value="kind">{{ t(`fleet.jobs.history.${kind}`) }}</option>
            </select>
          </label>
        </div>
        <FilterBar columns="3">
          <Select v-model="filters.repoId">
            <SelectTrigger data-testid="fleet-filter-repo" :aria-label="t('fleet.jobs.filters.repo')"><SelectValue :placeholder="t('fleet.jobs.filters.repo')" /></SelectTrigger>
            <SelectContent>
              <SelectItem :value="ALL">{{ t('fleet.jobs.filters.allRepos') }}</SelectItem>
              <SelectItem v-for="repo in repoFilterOptions" :key="repo.value" :value="repo.value">{{ repo.label }}</SelectItem>
            </SelectContent>
          </Select>
          <Select v-model="filters.runnerId">
            <SelectTrigger data-testid="fleet-filter-runner" :aria-label="t('fleet.jobs.filters.runner')"><SelectValue :placeholder="t('fleet.jobs.filters.runner')" /></SelectTrigger>
            <SelectContent>
              <SelectItem :value="ALL">{{ t('fleet.jobs.filters.allRunners') }}</SelectItem>
              <SelectItem v-for="runner in options.runners.value" :key="runner.id" :value="runner.id">{{ runner.name }}</SelectItem>
            </SelectContent>
          </Select>
          <Select v-model="filters.requestedById">
            <SelectTrigger data-testid="fleet-filter-requester" :aria-label="t('fleet.jobs.filters.requester')"><SelectValue :placeholder="t('fleet.jobs.filters.requester')" /></SelectTrigger>
            <SelectContent>
              <SelectItem :value="ALL">{{ t('fleet.jobs.filters.allRequesters') }}</SelectItem>
              <SelectItem v-for="member in people.members.value" :key="member.userId" :value="member.userId">{{ member.name || member.email }}</SelectItem>
            </SelectContent>
          </Select>
        </FilterBar>

      </details>
      <button v-if="filtered" type="button" class="text-sm text-link hover:underline" data-testid="fleet-clear" @click="clearFilters">{{ t('fleet.jobs.history.clear') }}</button>
    </div>

    <!-- US-004: the named focus successor after paging or clearing filters. Rendered in every state,
         because the pager focuses it while the next page is still loading. -->
    <h2 id="fleet-jobs-results-heading" tabindex="-1" class="text-sm font-medium text-muted-foreground">{{ t('fleet.jobs.resultsHeading') }}</h2>

    <LoadingState v-if="pending" />
    <ErrorState v-else-if="loadFailed" @retry="reload()" />
    <EmptyState v-else-if="jobsApi.jobs.value.length === 0" :message="t(filtered ? 'fleet.jobs.history.noMatches' : 'fleet.jobs.empty')">
      <template #action>
        <div v-if="!filtered" class="mt-4 flex flex-wrap justify-center gap-4 text-sm">
          <NuxtLink :to="`/${slug}/repos`" class="text-link underline-offset-4 hover:underline" data-testid="fleet-jobs-empty-repos">{{ t('fleet.jobs.emptyRepos') }}</NuxtLink>
          <NuxtLink v-if="canDispatch" :to="`/${slug}/fleet/dispatch`" class="text-link underline-offset-4 hover:underline" data-testid="fleet-jobs-empty-dispatch">{{ t('fleet.jobs.emptyDispatch') }}</NuxtLink>
        </div>
      </template>
    </EmptyState>
    <template v-else>
      <!-- US-005: the rows are the last good answer, and the notice says so. Retry re-reads without
           moving focus (a background refresh never steals it). -->
      <div
        v-if="staleAt"
        class="flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted px-3 py-2 text-sm"
        role="status"
        data-testid="fleet-jobs-stale"
      >
        <span>{{ t('common.staleSince', { time: dates.dateTime(staleAt) }) }}</span>
        <Button variant="outline" size="sm" data-testid="fleet-jobs-stale-retry" @click="reload()">
          {{ t('common.retry') }}
        </Button>
      </div>
      <ul class="divide-y rounded-lg border bg-card" data-testid="fleet-jobs-table">
        <li v-for="job in sortedJobs" :key="job.id" :data-testid="`fleet-job-row-${job.id}`">
          <div class="grid min-w-0 gap-3 p-4 text-sm lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_auto_auto] lg:items-center">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{{ codeLabel(t, te, 'fleet.command', job.command) }}</Badge>
                <NuxtLink :to="`/${slug}/fleet/jobs/${job.id}`" class="break-all font-medium text-link hover:underline">{{ jobFeatureLabel(job, t) }}</NuxtLink>
              </div>
              <p class="break-words text-xs text-muted-foreground">
                {{ options.repoName(job.repoId) }} · {{ jobRequesterLabel(job, people.nameOf, t) }}
              </p>
              <div class="flex flex-wrap gap-x-3 text-xs text-link">
                <span v-if="job.ticketCount && permissions.has('ticket.read')" class="text-muted-foreground" data-testid="run-ticket-count">{{ t('fleet.jobs.detail.tickets') }} · {{ job.ticketCount }}</span>
                <NuxtLink v-if="job.scheduleId && permissions.has('fleet.schedule.read')" :to="`/${slug}/fleet/schedules/${job.scheduleId}`">{{ t('fleet.jobs.history.schedule') }}</NuxtLink>
                <NuxtLink v-if="job.threadId && permissions.has('thread.read')" :to="`/${slug}/threads/${job.threadId}`">{{ t('fleet.jobs.history.thread') }}</NuxtLink>
              </div>
            </div>
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <FleetJobStateBadge :state="job.state" />
                <Badge v-if="job.pendingApprovals > 0" variant="default" :data-testid="`fleet-job-needs-approval-${job.id}`">{{ t('fleet.jobs.needsApproval', { count: job.pendingApprovals }) }}</Badge>
              </div>
              <p v-if="job.currentPhase || job.currentStoryId" class="break-all text-xs">{{ [job.currentPhase, job.currentStoryId].filter(Boolean).join(' · ') }}</p>
              <p class="break-all text-xs text-muted-foreground">{{ options.runnerName(job.runnerId) || t('fleet.jobs.history.unassigned') }}</p>
            </div>
            <div class="space-y-1 lg:text-right">
              <span class="tabular-nums">{{ formatUsd(job.costSpentUsd) }} · {{ elapsed(job) }}</span>
              <p class="text-xs text-muted-foreground">{{ t('fleet.jobs.table.queued') }} {{ dates.dateTime(job.queuedAt) }}</p>
            </div>
            <button
              type="button"
              class="min-h-10 rounded-md border px-3 hover:bg-muted"
              :aria-expanded="expanded === job.id"
              :aria-label="`${t('fleet.jobs.history.inspect')} · ${jobFeatureLabel(job, t)}`"
              :data-testid="`inspect-${job.id}`"
              @click="expanded = expanded === job.id ? null : job.id"
            >{{ t(expanded === job.id ? 'fleet.jobs.history.hide' : 'fleet.jobs.history.inspect') }}</button>
          </div>
          <FleetRunInspector v-if="expanded === job.id" :slug="slug" :summary="job" @changed="reload()" />
        </li>
      </ul>
      <div class="flex items-center justify-between text-sm text-muted-foreground">
        <span>{{ t('fleet.jobs.history.total', { count: jobsApi.total.value }) }}</span>
        <div class="flex gap-2">
          <Button variant="outline" size="sm" :disabled="page <= 1" @click="goTo(page - 1, true)">{{ t('fleet.jobs.previous') }}</Button>
          <Button variant="outline" size="sm" :disabled="!jobsApi.hasNext.value" @click="goTo(page + 1, true)">{{ t('fleet.jobs.next') }}</Button>
        </div>
      </div>
    </template>
    <RepoConfigList v-if="permissions.has('fleet.repo.config.read')" :slug="slug" :repos="options.repos.value" />
  </div>
</template>
