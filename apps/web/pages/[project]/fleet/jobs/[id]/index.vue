<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ApiError, extractApiError } from '~/composables/useApi'
import { createDebouncer } from '~/lib/debounce'
import { budgetStopPolicyId } from '~/lib/fleet-budgets'
import { loadFleetJobDetail } from '~/lib/fleet-job-detail'
import { canCancelJob, canDismissJob, canRequeueJob, canUndismissJob, fixDispatchQuery, isActiveJobState, isConfigJob, isJobDismissed, isTerminalJobState, mayHaveBundle, mergeEvents, REQUEUEABLE_JOB_STATES, safePrUrl, showFixAction, wipPushStatus } from '~/lib/fleet-jobs'
import { jobFeatureLabel, jobRequesterLabel, preserveJobLabels } from '~/lib/fleet-job-labels'
import { jobReasonKey, latestWithheldLine, noticeText } from '~/lib/fleet-job-reasons'
import type { JobViewer } from '~/lib/fleet-jobs'
import type { DispatchResultDto, FleetJobDto, FleetJobEventDto } from '~/lib/fleet-types'
import FleetJobProgress from '~/components/fleet/FleetJobProgress.vue'
import FleetJobPipeline from '~/components/fleet/story-graph/FleetJobPipeline.vue'
import FleetJobStateBadge from '~/components/fleet/FleetJobStateBadge.vue'
import FleetJobTimeline from '~/components/fleet/FleetJobTimeline.vue'
import FleetJobWorkflow from '~/components/fleet/FleetJobWorkflow.vue'
import FleetJobOpenItems from '~/components/fleet/FleetJobOpenItems.vue'
import FleetJobAgentResult from '~/components/fleet/FleetJobAgentResult.vue'
import { draftRunPrNumber } from '~/lib/fleet-rulings'
import FleetPlacementResult from '~/components/fleet/FleetPlacementResult.vue'
import { useApprovalCountdown } from '~/composables/useApprovalCountdown'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import type { JobApprovalRow } from '~/composables/useApprovalInbox'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { inboxHref, pendingApproval, sortPendingRequests } from '~/lib/approval-requests'
import { bashSummary } from '~/lib/fleet-bash-mode'
import { codeLabel } from '~/lib/fleet-i18n'
import ConfigJobPanel from '~/components/fleet/config/ConfigJobPanel.vue'
import ConfigPrDialog from '~/components/fleet/config/ConfigPrDialog.vue'
import FleetJobApprovals from '~/components/fleet/JobApprovals.vue'
import FleetJobAnalytics from '~/components/fleet/JobAnalytics.vue'
import { bundleExpiredByLogs, logAttemptEpochs } from '~/lib/fleet-job-logs-link'
import type { FleetJobLogListDto } from '~/lib/fleet-log-types'
import { ticketsQueryValue } from '~/lib/fleet-ticket-links'
import { STATUS_DOT, TICKET_CHIP_CLASS, TICKET_DOT_CLASS } from '~/lib/ticket-chips'
import { useLocalDates } from '~/lib/local-dates'

definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const jobId = route.params.id as string
const i18n = useI18n()
const { t, te } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const auth = useAuth()
const jobsApi = useFleetJobs(slug)
const options = useFleetDispatchOptions(slug)
const people = useProjectMemberNames(slug)
const configApi = useFleetRepoConfig(slug)
/** S3 §6: the open state of the "Open regenerate PR" dialog. */
const regenOpen = ref(false)
const { permissions } = useProjectPermissions(slug)

const logsApi = useFleetJobLogs(slug, jobId)
/** S2a §4.2: the log list drives the timeline's "Full log" rows and the expired-bundle button. */
const logList = ref<FleetJobLogListDto | null>(null)
/** D357: a bundle download answered 410. */
const bundleGone = ref(false)

const inbox = useApprovalInbox()
const { now } = useApprovalCountdown()
/**
 * US-005: the cancel and requeue routes are approval-gated, so a gated answer is the request that now
 * waits for a decision — not the job. This tab holds it under one key per operation, so the action is
 * not offered twice and the request stays reachable from the page. The store is tab-wide (the run
 * inspector reads the same keys) and is written only from the click handlers, never during setup or SSR.
 */
const held = useHeldRequests()
const cancelKey = `fleet.job.cancel:${jobId}`
const requeueKey = `fleet.job.requeue:${jobId}`
/**
 * US-009: dismiss and undismiss share one permission key (`fleet.job.dismiss`), so the two holds need
 * their own keys — otherwise a pending dismissal would read as a pending undo.
 */
const dismissKey = `fleet.job.dismiss:${jobId}`
const undismissKey = `fleet.job.undismiss:${jobId}`
/** Both writes submit nothing: the action names its job, so the held fingerprint is the empty payload. */
const EMPTY_PAYLOAD = requestFingerprint({})
/** The request this tab is still waiting on for each action, or null when the action is offered. */
const cancelHold = computed(() => held.held(cancelKey))
const requeueHold = computed(() => held.held(requeueKey))
const dismissHold = computed(() => held.held(dismissKey))
const undismissHold = computed(() => held.held(undismissKey))
/** D297 / P3b US-007: this job's requests on the approval engine, pending first by soonest expiry. */
const jobApprovals = ref<JobApprovalRow[]>([])

const job = ref<FleetJobDto | null>(null)
const pending = ref(true)
const loadFailed = ref(false)
const busy = ref(false)
const confirmCancel = ref(false)
const requeueResult = ref<DispatchResultDto | null>(null)

const events = ref<FleetJobEventDto[]>([])
const eventPage = ref(0)
const moreEvents = ref(false)
const loadingEvents = ref(false)
/**
 * US-005 / finding 07-05: the event read belongs to this page, so its failure is recorded here and
 * handed to the presentational timeline, which shows it inline with a Retry.
 */
const eventsFailed = ref(false)
/** The page the last failed read asked for, so one Retry repeats exactly that page. */
const failedEventsPage = ref<number | null>(null)

/** Permissions P1 US-008: one flag per key its route requires; no flag comes from a role name. */
const viewer = computed<JobViewer>(() => ({
  userId: auth.user.value?.id ?? null,
  canCancel: permissions.value.has('fleet.job.cancel'),
  canRequeue: permissions.value.has('fleet.job.requeue'),
  canDispatch: permissions.value.has('fleet.job.dispatch'),
  canDismiss: permissions.value.has('fleet.job.dismiss'),
}))
/** S3 §6: the config panel edits through `fleet.job.config.edit`, which is not a job-route key. */
const canEditConfig = computed(() => permissions.value.has('fleet.job.config.edit'))
/** S3 §6: config jobs run no nax session; the page shows the config panel instead of progress, stories and cost. */
const configJob = computed(() => job.value !== null && isConfigJob(job.value))
const jobTitle = computed(() => job.value === null ? '' : jobFeatureLabel(job.value, t))
/**
 * R3-30: the thread row exists to link the thread. A THREAD job is titled by its thread, so its name
 * repeats the page title — it still shows whenever it can link; otherwise only when it adds a name.
 */
const showThreadRow = computed(() => {
  const current = job.value
  if (current === null || !current.threadTitle) return false
  return current.threadId !== null || current.threadTitle !== jobTitle.value
})
const canCancel = computed(() => job.value !== null && canCancelJob(job.value, viewer.value))
const canRequeue = computed(() => job.value !== null && canRequeueJob(job.value, viewer.value))
/**
 * US-009: the failure actions. `dismissed` reads `attentionDismissedAt` — the note is shown to every
 * viewer, while Dismiss and Undo follow the `fleet.job.dismiss` key through the pure rules.
 */
const canDismiss = computed(() => job.value !== null && canDismissJob(job.value, viewer.value))
const dismissed = computed(() => job.value !== null && isJobDismissed(job.value))
const canUndismiss = computed(() => job.value !== null && canUndismissJob(job.value, viewer.value))
/** US-007: the API names the dismisser; a null name (a removed principal) reads as a nameless note. */
const dismissedNote = computed(() => {
  const name = job.value?.attentionDismissedByName ?? null
  return name === null ? t('fleet.jobs.detail.dismissed') : t('fleet.jobs.detail.dismissedBy', { name })
})
const showDispatchRun = computed(() => job.value !== null && job.value.command === 'PLAN' && job.value.state === 'COMPLETED' && job.value.resultBranch !== null && viewer.value.canDispatch)
const showFix = computed(() => job.value !== null && showFixAction(job.value, viewer.value.canDispatch))
const fixDispatchHref = computed(() => {
  const current = job.value
  if (!current) return `/${slug}/fleet/dispatch`
  const query = fixDispatchQuery(current)
  return query ? { path: `/${slug}/fleet/dispatch`, query } : `/${slug}/fleet/dispatch`
})
const dispatchRunHref = computed(() => {
  const current = job.value
  if (!current || !current.resultBranch) return `/${slug}/fleet/dispatch`
  // C9 §4: the RUN keeps the PLAN's tickets.
  const tickets = ticketsQueryValue(current.tickets)
  return { path: `/${slug}/fleet/dispatch`, query: { command: 'RUN', repoId: current.repoId, feature: current.feature, ref: current.resultBranch, ...(tickets ? { tickets } : {}) } }
})
const showBundle = computed(() => job.value !== null && !configJob.value && mayHaveBundle(job.value.state))
const bundleExpired = computed(() => bundleGone.value || bundleExpiredByLogs(logList.value))
const logAttempts = computed(() => logAttemptEpochs(logList.value))
const logsHref = `/${slug}/fleet/jobs/${jobId}/logs`
const prUrl = computed(() => safePrUrl(job.value?.resultPrUrl))
const wipPush = computed(() => wipPushStatus(job.value?.wipPush))
const budgetPolicyId = computed(() => budgetStopPolicyId(job.value?.stateReason))
/** R3-30: an internal runner reason shows plain copy; the raw text stays beneath it. */
const stateReasonKey = computed(() => jobReasonKey(job.value?.stateReason))
/**
 * The job's own events, which are read whether or not the timeline is open. They load oldest first, so the pages
 * loaded so far may not reach a line written late in a long job; a live job reads on as events arrive.
 */
const maskedNoticeText = computed(() => {
  const line = job.value === null ? null : latestWithheldLine(events.value, job.value)
  return line === null ? null : noticeText(t, line)
})
const cancelPending = computed(() => job.value !== null && job.value.cancelRequestedAt !== null && !isTerminalJobState(job.value.state))
const showApprovals = computed(() => job.value !== null && (job.value.bashMode !== 'raw' || jobApprovals.value.length > 0))
/**
 * D297 / P3b US-007: the pending request that expires soonest — the one nax denies first, and the one the
 * callout opens. Empty until the list loads, which leaves Review on the inbox itself.
 */
const soonestPending = computed(() => {
  const open = jobApprovals.value.map((row) => row.request).filter((request) => request.status === 'pending')
  return sortPendingRequests(open)[0] ?? null
})
const reviewHref = computed(() => inboxHref(slug, soonestPending.value?.id))

async function loadApprovals(): Promise<void> {
  jobApprovals.value = await inbox.listForJob(jobId)
}

async function loadLogList(): Promise<void> {
  logList.value = await logsApi.list()
}

/**
 * Events only append (ordered by seq), so refetching from the last loaded page is enough.
 *
 * US-005: a failed page keeps the rows already merged, records the failure and remembers the page
 * it asked for; the timeline renders that below the rows and its Retry calls `retryEvents`.
 */
async function loadEventsFrom(pageNo: number): Promise<void> {
  loadingEvents.value = true
  try {
    const res = await jobsApi.events(jobId, pageNo)
    events.value = mergeEvents(events.value, res.records ?? [])
    eventPage.value = pageNo
    moreEvents.value = res.hasNext === true
    eventsFailed.value = false
    failedEventsPage.value = null
  }
  catch (err: unknown) {
    eventsFailed.value = true
    failedEventsPage.value = pageNo
    throw err
  }
  finally {
    loadingEvents.value = false
  }
}

/** US-005: the timeline's Load more; a failure is recorded for the inline error, not thrown at the click. */
function loadMoreEvents(): void {
  void loadEventsFrom(eventPage.value + 1).catch(() => undefined)
}

/** US-005: one Retry click repeats the failed page once, and never reloads the job. */
function retryEvents(): void {
  const pageNo = failedEventsPage.value ?? Math.max(eventPage.value, 1)
  void loadEventsFrom(pageNo).catch(() => undefined)
}

async function loadJob(): Promise<boolean> {
  try {
    job.value = await jobsApi.get(jobId)
    loadFailed.value = false
    return true
  }
  catch (err: unknown) {
    loadFailed.value = true
    toast.error(extractApiError(err))
    return false
  }
  finally {
    pending.value = false
  }
}

function initializeRelatedData(): void {
  // US-005: a failed first page is recorded in `eventsFailed`, so the timeline shows an inline error
  // with Retry instead of "No events yet" — the failure is reported there, not as a toast.
  void loadEventsFrom(1).catch(() => undefined)
  // Approvals are secondary: a failure leaves the page usable.
  void loadApprovals().catch((err: unknown) => toast.error(extractApiError(err)))
  // Logs are secondary too: without the list the timeline has no "Full log" rows, the header link still works.
  void loadLogList().catch(() => undefined)
  // Names are cosmetic: a failure leaves ids (or "Unknown member") on screen.
  void options.load().catch(() => undefined)
  void people.load().catch(() => undefined)
}

async function loadJobDetail(): Promise<void> {
  await loadFleetJobDetail(loadJob, initializeRelatedData)
}

onMounted(loadJobDetail)

/** A busy job's runner logs can push new rows past the loaded page: follow hasNext, bounded (D139). */
const LIVE_CATCH_UP_PAGES = 10
async function catchUpEvents(): Promise<void> {
  await loadEventsFrom(Math.max(eventPage.value, 1))
  for (let i = 0; i < LIVE_CATCH_UP_PAGES && moreEvents.value; i += 1) {
    await loadEventsFrom(eventPage.value + 1)
  }
}

/** D396: bumped on every live reload; the Cost & quality section refetches on it (ingest completion publishes one). */
const analyticsReload = ref(0)
/** US-005: only the newest live answer may update the page — an older one would restore stale actions. */
let reloadRequestId = 0

/**
 * US-005: releases the holds this reloaded job has left behind, and answers whether this answer is
 * still the newest one. A cancellation the job itself shows (or a job that ended) owes nothing to a
 * cancel request; a job that left the requeueable states has been requeued, which settles its retry.
 * Otherwise the pending request is re-read: a rejected or expired request leaves the job unchanged, so
 * only the request can say the hold is over. A terminal state does not release the retry hold — every
 * requeueable state is terminal, and the pending answer is followed by a reload.
 */
async function releaseSettledHolds(next: FleetJobDto, requestId: number): Promise<boolean> {
  if (isTerminalJobState(next.state) || next.cancelRequestedAt !== null) held.release(cancelKey)
  if (!REQUEUEABLE_JOB_STATES.includes(next.state)) held.release(requeueKey)
  // US-009: the job itself answers one of the two dismissal holds. A job the reload reads as
  // dismissed has had its dismiss request applied; one it reads as not dismissed has had its undo.
  if (isJobDismissed(next)) held.release(dismissKey)
  else held.release(undismissKey)
  for (const key of [cancelKey, requeueKey, dismissKey, undismissKey]) {
    const current = held.held(key)
    if (current === null) continue
    const approval = await inbox.get(current.requestId).catch(() => null)
    if (requestId !== reloadRequestId) return false
    if (approval?.id === current.requestId && approval.status !== 'pending') held.release(key)
  }
  return true
}

/** Live: never flip `pending` (it would swap the page for LoadingState); a failure waits for the next event. */
async function reloadSilently(): Promise<void> {
  const requestId = ++reloadRequestId
  analyticsReload.value += 1
  try {
    const next = await jobsApi.get(jobId)
    // US-005: an answer that lands after a newer one is dropped whole — its state, its controls and
    // its related lists belong to a job that has already moved on.
    if (requestId !== reloadRequestId) return
    if (!await releaseSettledHolds(next, requestId)) return
    job.value = next
    await catchUpEvents()
    await loadApprovals()
    await loadLogList()
  }
  catch {
    // The next live event or a resync retries.
  }
}

const liveReload = createDebouncer(() => { void reloadSilently() }, 300)
onBeforeUnmount(() => liveReload.cancel())
useProjectEvents(slug, {
  onFleetJob: (event) => {
    if (event.jobId === jobId) liveReload.trigger()
  },
  // P3b US-007: a request of this project decided elsewhere changes the rows.
  onApprovalRequest: () => liveReload.trigger(),
  // A new attempt's first bytes add its "Full log" row; growth of a known stream changes nothing here.
  onFleetLog: (event) => {
    if (event.jobId === jobId && !logAttempts.value.includes(event.leaseEpoch)) liveReload.trigger()
  },
  onResync: () => liveReload.trigger(),
})

async function act(run: () => Promise<void>): Promise<void> {
  busy.value = true
  try {
    await run()
  }
  catch (err: unknown) {
    toast.error(extractApiError(err))
  }
  finally {
    busy.value = false
  }
}

/**
 * B1: a mutation response carries the whole job (so its tickets, state and timestamps are current) but
 * sends `requesterName` and `threadTitle` as null. Keep the labels the page already resolved, so a
 * THREAD title and an agent requester survive a cancel or requeue with no live refresh behind it.
 */
function applyJobResponse(next: FleetJobDto): void {
  // B3: a mutation answer is newer than any live read already in flight, so bump the reload generation —
  // an older GET that lands after this is dropped whole instead of overwriting the dismissal change.
  reloadRequestId += 1
  job.value = preserveJobLabels(next, job.value)
}

const cancelJob = (): Promise<void> => act(async () => {
  const current = job.value
  // US-005: nothing to cancel once the job has ended, or while this tab waits on its cancel request.
  // Re-checked here, after the confirmation, because a live answer can land while the dialog is open.
  if (current === null || cancelHold.value !== null || !canCancelJob(current, viewer.value)) {
    confirmCancel.value = false
    return
  }
  const answer = await jobsApi.cancel(jobId)
  confirmCancel.value = false
  // US-001: the route is approval-gated, so a 202 answers the approval request instead of the job. Nothing
  // was cancelled: hold the request for this tab, name it and keep the job on screen rather than
  // applying the summary as one.
  if (pendingApproval(answer, 'fleet.job.cancel')) {
    held.hold(cancelKey, { requestId: answer.id, fingerprint: EMPTY_PAYLOAD })
    toast.success(t('fleet.jobs.toast.cancelPendingApproval', { id: answer.id }))
    return
  }
  applyJobResponse(answer)
  toast.success(t('fleet.jobs.toast.cancelRequested'))
})

const requeueJob = (): Promise<void> => act(async () => {
  const current = job.value
  // US-005: a held retry, or a job that is no longer requeueable, sends no request.
  if (current === null || requeueHold.value !== null || !canRequeueJob(current, viewer.value)) return
  const result = await jobsApi.requeue(jobId)
  // US-001: the requeue route is approval-gated as well, so a pending answer is the approval request
  // and not the requeued job (which has no `job` to apply). Nothing ran: hold it for this tab and
  // name the request.
  if (pendingApproval(result, 'fleet.job.requeue')) {
    held.hold(requeueKey, { requestId: result.id, fingerprint: EMPTY_PAYLOAD })
    toast.success(t('fleet.jobs.toast.requeuePendingApproval', { id: result.id }))
    return
  }
  applyJobResponse(result.job)
  requeueResult.value = result
  toast.success(t('fleet.jobs.toast.requeued'))
  await catchUpEvents()
})

/**
 * US-009: a gated dismiss answers the approval request (202) instead of the job — the summary is the
 * one `fleet.job.dismiss` carries for either route. Nothing was dismissed: hold the request under the
 * dismiss key, name it and keep the job on screen. An applied dismissal is a job response, so it goes
 * through `applyJobResponse` and keeps the labels the answer cannot carry.
 */
const dismissJob = (): Promise<void> => act(async () => {
  const current = job.value
  if (current === null || dismissHold.value !== null || !canDismissJob(current, viewer.value)) return
  const answer = await jobsApi.dismiss(jobId)
  if (pendingApproval(answer, 'fleet.job.dismiss')) {
    held.hold(dismissKey, { requestId: answer.id, fingerprint: EMPTY_PAYLOAD })
    toast.success(t('fleet.jobs.toast.dismissPendingApproval', { id: answer.id }))
    return
  }
  applyJobResponse(answer)
  toast.success(t('fleet.jobs.toast.dismissed'))
})

/** US-009: undo — the same pending-approval shape under the undismiss key, and its own toast. */
const undismissJob = (): Promise<void> => act(async () => {
  const current = job.value
  if (current === null || undismissHold.value !== null || !canUndismissJob(current, viewer.value)) return
  const answer = await jobsApi.undismiss(jobId)
  if (pendingApproval(answer, 'fleet.job.dismiss')) {
    held.hold(undismissKey, { requestId: answer.id, fingerprint: EMPTY_PAYLOAD })
    toast.success(t('fleet.jobs.toast.undismissPendingApproval', { id: answer.id }))
    return
  }
  applyJobResponse(answer)
  toast.success(t('fleet.jobs.toast.undismissed'))
})

/** D357: a 410 turns the button into "Bundle expired" for the rest of the visit. */
const downloadBundle = (): Promise<void> => act(async () => {
  try {
    await jobsApi.downloadBundle(jobId)
  }
  catch (err: unknown) {
    if (err instanceof ApiError && err.code === 410) bundleGone.value = true
    throw err
  }
})

/** S3 §6: drift -> regenerate PR for the same repo; the new job page follows. */
const regenerate = (body: { prTitle: string; prBody: string }): Promise<void> => act(async () => {
  const current = job.value
  if (!current) return
  // S3 §4.2 (B1): `{ job, placement }`, like dispatch and requeue.
  const created = await configApi.submitRegenerate(current.repoId, body)
  regenOpen.value = false
  await navigateTo(`/${slug}/fleet/jobs/${created.job.id}`)
})

const formatTime = (iso: string | null): string => dates.dateTime(iso)
</script>

<template>
  <div class="space-y-6">
    <LoadingState v-if="pending" />
    <ErrorState v-else-if="loadFailed || !job" @retry="loadJobDetail()" />
    <template v-else>
      <PageHeader :title="jobTitle" :subtitle="`${codeLabel(t, te, 'fleet.command', job.command)} | ${options.settled.value ? options.repoName(job.repoId) : t('common.loading')} @ ${job.ref}`">
        <template #actions>
          <NuxtLink :to="logsHref" class="inline-flex h-10 items-center rounded-md border border-input px-4 text-sm hover:bg-muted" data-testid="fleet-job-logs-link">
            {{ t('fleet.jobs.actions.logs') }}
          </NuxtLink>
          <Button v-if="showBundle" variant="outline" :disabled="busy || bundleExpired" data-testid="fleet-job-bundle" @click="downloadBundle()">
            {{ bundleExpired ? t('fleet.jobs.actions.bundleExpired') : t('fleet.jobs.actions.bundle') }}
          </Button>
          <Button v-if="canDismiss" variant="outline" :disabled="busy || dismissHold !== null" data-testid="fleet-job-dismiss" @click="dismissJob()">
            {{ t('fleet.jobs.actions.dismiss') }}
          </Button>
          <Button v-if="canRequeue" variant="outline" :disabled="busy || requeueHold !== null" data-testid="fleet-job-requeue" @click="requeueJob()">
            {{ t('fleet.jobs.actions.requeue') }}
          </Button>
          <NuxtLink v-if="showDispatchRun" :to="dispatchRunHref" class="inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90" data-testid="fleet-job-dispatch-run">
            {{ t('fleet.jobs.actions.dispatchRun') }}
          </NuxtLink>
          <NuxtLink v-if="showFix" :to="fixDispatchHref" class="inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90" data-testid="fleet-job-dispatch-fix">
            {{ t('fleet.jobs.actions.dispatchFix') }}
          </NuxtLink>
          <Button v-if="canCancel" variant="destructive" :disabled="busy || cancelHold !== null" data-testid="fleet-job-cancel" @click="confirmCancel = true">
            {{ t('fleet.jobs.actions.cancel') }}
          </Button>
        </template>
      </PageHeader>

      <FleetBudgetBanner :slug="slug" :repo-name="options.repoName" />

      <div class="flex flex-wrap items-center gap-3">
        <FleetJobStateBadge :state="job.state" />
        <span v-if="job.command === 'FIX' && job.fixOutcome === 'pushed'" data-testid="fleet-job-fix-outcome">{{ t('fleet.fixOutcome.pushed') }}</span>
        <span v-else-if="job.command === 'FIX' && job.fixOutcome === 'nothing'" data-testid="fleet-job-fix-outcome">{{ t('fleet.fixOutcome.nothing') }}</span>
        <span v-if="job.command === 'FIX' && job.fixReady" data-testid="fleet-job-fix-ready">
          <template v-if="job.fixReady.markedReady">
            {{ t('fleet.fixReady.markedReady') }}
            <template v-if="job.fixReady.replied !== undefined"> {{ t('fleet.fixReady.replies', { count: job.fixReady.replied }) }}</template>
            <template v-if="job.fixReady.resolved !== undefined"> {{ t('fleet.fixReady.resolved', { count: job.fixReady.resolved }) }}</template>
          </template>
          <template v-else-if="job.fixReady.readyHeld">{{ t('fleet.fixReady.held', { reason: job.fixReady.readyHeld }) }}</template>
          <template v-else>{{ t('fleet.fixReady.heldNoReason') }}</template>
        </span>
        <span v-if="job.stateReason" class="text-sm text-muted-foreground" :title="job.stateReason" data-testid="fleet-job-state-reason">
          <template v-if="budgetPolicyId">
            {{ t('fleet.jobs.detail.budgetStop') }}
            <NuxtLink :to="`/${slug}/fleet/budgets`" class="text-link underline-offset-4 hover:underline" data-testid="fleet-job-budget-link">{{ t('fleet.jobs.detail.budgetStopLink') }}</NuxtLink>
          </template>
          <template v-else>
            {{ stateReasonKey ? t(stateReasonKey) : job.stateReason }}
            <span v-if="stateReasonKey" class="block text-xs" data-testid="fleet-job-state-reason-raw">{{ job.stateReason }}</span>
          </template>
        </span>
        <span v-if="cancelPending" class="text-sm text-muted-foreground" data-testid="fleet-job-cancel-pending">
          {{ t('fleet.jobs.detail.cancelRequested', { at: formatTime(job.cancelRequestedAt) }) }}
        </span>
        <span v-if="job.scheduleId" class="text-sm text-muted-foreground" data-testid="fleet-job-schedule">
          {{ t('fleet.jobs.detail.fromSchedule') }}
          <NuxtLink :to="`/${slug}/fleet/schedules/${job.scheduleId}`" class="text-link underline-offset-4 hover:underline" data-testid="fleet-job-schedule-link">{{ t('fleet.jobs.detail.openSchedule') }}</NuxtLink>
        </span>
        <span v-if="job.coalescedCount > 0" class="text-sm text-muted-foreground" data-testid="fleet-job-coalesced">
          {{ t('fleet.jobs.detail.coalesced', { count: job.coalescedCount }) }}
        </span>
      </div>

      <!--
        US-009: the dismissal note. Everyone who can open the job reads who dismissed the failure;
        only a viewer holding fleet.job.dismiss is offered Undo, which waits on its own hold.
      -->
      <div v-if="dismissed" class="flex flex-wrap items-center gap-3 text-sm text-muted-foreground" role="status" data-testid="fleet-job-dismissed">
        <span data-testid="fleet-job-dismissed-note">{{ dismissedNote }}</span>
        <Button v-if="canUndismiss" size="sm" variant="outline" :disabled="busy || undismissHold !== null" data-testid="fleet-job-undismiss" @click="undismissJob()">
          {{ t('fleet.jobs.actions.undismiss') }}
        </Button>
      </div>

      <!-- US-005: a held cancel or retry names the request waiting for a decision, and stays on screen. -->
      <div v-if="cancelHold || requeueHold || dismissHold || undismissHold" class="space-y-1 text-sm" role="status">
        <p v-if="cancelHold" data-testid="fleet-job-cancel-pending-approval">
          <NuxtLink :to="inboxHref(slug, cancelHold.requestId)" class="text-link underline-offset-4 hover:underline">{{ t('fleet.jobs.toast.cancelPendingApproval', { id: cancelHold.requestId }) }}</NuxtLink>
        </p>
        <p v-if="requeueHold" data-testid="fleet-job-requeue-pending-approval">
          <NuxtLink :to="inboxHref(slug, requeueHold.requestId)" class="text-link underline-offset-4 hover:underline">{{ t('fleet.jobs.toast.requeuePendingApproval', { id: requeueHold.requestId }) }}</NuxtLink>
        </p>
        <p v-if="dismissHold" data-testid="fleet-job-dismiss-pending-approval">
          <NuxtLink :to="inboxHref(slug, dismissHold.requestId)" class="text-link underline-offset-4 hover:underline">{{ t('fleet.jobs.toast.dismissPendingApproval', { id: dismissHold.requestId }) }}</NuxtLink>
        </p>
        <p v-if="undismissHold" data-testid="fleet-job-undismiss-pending-approval">
          <NuxtLink :to="inboxHref(slug, undismissHold.requestId)" class="text-link underline-offset-4 hover:underline">{{ t('fleet.jobs.toast.undismissPendingApproval', { id: undismissHold.requestId }) }}</NuxtLink>
        </p>
      </div>

      <div v-if="job.pendingApprovals > 0" class="flex flex-wrap items-center gap-3 rounded-md border border-primary p-4 text-sm" data-testid="fleet-job-approval-callout">
        <span class="font-medium">{{ t('fleet.jobs.detail.waitingApproval', { count: job.pendingApprovals }) }}</span>
        <NuxtLink :to="reviewHref" class="text-link underline-offset-4 hover:underline" data-testid="fleet-job-approval-review">{{ t('fleet.jobs.detail.reviewApproval') }}</NuxtLink>
      </div>

      <section v-if="requeueResult" class="space-y-2" data-testid="fleet-job-requeue-result">
        <h2 class="text-sm font-medium">{{ t('fleet.jobs.requeuePlacement') }}</h2>
        <FleetPlacementResult v-if="requeueResult" :slug="slug" :result="requeueResult" :runner-name="options.runnerName" hide-open-link />
      </section>

      <FleetJobApprovals v-if="showApprovals" :slug="slug" :approvals="jobApprovals" :now="now" />

      <Tabs :default-value="route.hash === '#timeline' ? 'timeline' : 'overview'" class="space-y-5">
        <TabsList :aria-label="jobTitle" class="flex h-auto w-fit max-w-full flex-wrap justify-start">
          <TabsTrigger value="overview">{{ t('pageTabs.overview') }}</TabsTrigger>
          <TabsTrigger v-if="!configJob" value="analytics">{{ t('pageTabs.analytics') }}</TabsTrigger>
          <TabsTrigger value="timeline">{{ t('pageTabs.timeline') }}</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" class="space-y-5">
          <p v-if="maskedNoticeText" class="break-words rounded-md border border-status-review bg-muted p-3 text-sm" role="status" data-testid="fleet-job-masked-notice">{{ maskedNoticeText }}</p>
          <FleetJobWorkflow v-if="job.workflow" :workflow="job.workflow" />
          <FleetJobAgentResult v-if="job.command === 'AGENT'" :agent-result="job.agentResult" />
          <FleetJobOpenItems v-if="draftRunPrNumber(job) !== null" :slug="slug" :job="job" />

          <ConfigJobPanel v-if="configJob" :job="job" :slug="slug" :can-work="canEditConfig" @regenerate="regenOpen = true" />

          <FleetJobProgress v-if="!configJob" :job="job" />
          <FleetJobPipeline v-if="!configJob" :job="job" />
          <p v-if="job.ruleOverride" data-testid="fleet-job-rule-override">{{ t('fleet.jobs.ruleOverride.summary', { files: job.ruleOverride.ruleFiles, mode: job.ruleOverride.rulesMode, context: job.ruleOverride.contextMode ?? '-', sha256: job.ruleOverride.sha256.slice(0, 8) }) }}</p>

          <dl class="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
            <div><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.runner') }}</dt><dd data-testid="fleet-job-runner">{{ job.runnerId === null ? t('fleet.jobs.detail.unassigned') : options.settled.value ? options.runnerName(job.runnerId) : t('common.loading') }}</dd></div>
            <div><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.requester') }}</dt><dd>{{ jobRequesterLabel(job, people.nameOf, t) }}</dd></div>
            <div v-if="!configJob && job.profiles.length > 0"><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.profiles') }}</dt><dd>{{ job.profiles.join(' > ') }}</dd></div>
            <div v-if="!configJob"><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.bash') }}</dt><dd data-testid="fleet-job-bash">{{ bashSummary(t, job.bashMode, job.approvalTimeoutSec) }}</dd></div>
            <div><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.queuedAt') }}</dt><dd>{{ formatTime(job.queuedAt) }}</dd></div>
            <div v-if="job.startedAt"><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.startedAt') }}</dt><dd>{{ formatTime(job.startedAt) }}</dd></div>
            <div v-if="job.finishedAt"><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.finishedAt') }}</dt><dd>{{ formatTime(job.finishedAt) }}</dd></div>
            <div v-if="isActiveJobState(job.state)"><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.heartbeat') }}</dt><dd>{{ formatTime(job.lastHeartbeatAt) }}</dd></div>
            <div v-if="!configJob && job.finishResult"><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.finishResult') }}</dt><dd data-testid="fleet-job-finish">{{ job.finishResult }}</dd></div>
            <div v-if="job.resultBranch || wipPush"><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.branch') }}</dt><dd class="break-all">{{ job.resultBranch ?? '-' }}<template v-if="job.resultSha"> ({{ job.resultSha.slice(0, 12) }})</template><span v-if="wipPush" class="block text-xs text-muted-foreground">{{ wipPush.key === 'failed' ? t('fleet.jobs.detail.wipPush.failed', { reason: wipPush.reason }) : t(`fleet.jobs.detail.wipPush.${wipPush.key}`) }}</span></dd></div>
            <div v-if="job.planFrom"><dt class="text-muted-foreground">{{ t('fleet.jobs.detail.planFrom') }}</dt><dd class="break-all">{{ job.planFrom }}</dd></div>
            <div v-if="job.resultPrUrl">
              <dt class="text-muted-foreground">{{ t('fleet.jobs.detail.pr') }}</dt>
              <dd>
                <a v-if="prUrl" :href="prUrl" target="_blank" rel="noopener noreferrer" class="break-all text-link underline-offset-4 hover:underline" data-testid="fleet-job-pr">{{ prUrl }}</a>
                <span v-else class="break-all">{{ job.resultPrUrl ?? '-' }}</span>
              </dd>
            </div>
            <!--
              A THREAD job is titled by its thread, so the row shows only when the name adds something to the
              title — except when it can link, which is the whole point of the row (R3-30).
            -->
            <div v-if="showThreadRow" data-testid="fleet-job-thread">
              <dt class="text-muted-foreground">{{ t('fleet.jobs.detail.thread') }}</dt>
              <dd class="break-all">
                <NuxtLink v-if="job.threadId" :to="`/${slug}/threads/${job.threadId}`" class="text-link underline-offset-4 hover:underline">{{ job.threadTitle }}</NuxtLink>
                <template v-else>{{ job.threadTitle }}</template>
              </dd>
            </div>
            <div v-if="job.tickets && job.tickets.length > 0" class="sm:col-span-3" data-testid="fleet-job-tickets">
              <dt class="text-muted-foreground">{{ t('fleet.jobs.detail.tickets') }}</dt>
              <dd class="mt-1 flex flex-wrap gap-2">
                <NuxtLink
                  v-for="linked in job.tickets"
                  :key="linked.ref"
                  :to="`/${slug}/tickets/${linked.ref}`"
                  :class="[TICKET_CHIP_CLASS, 'max-w-full hover:bg-muted']"
                  data-testid="fleet-job-ticket"
                  :data-ref="linked.ref"
                >
                  <span :class="[TICKET_DOT_CLASS, STATUS_DOT[linked.status] ?? 'bg-muted-foreground']" aria-hidden="true" />
                  <span class="font-mono">{{ linked.ref }}</span>
                  <span class="truncate">{{ linked.title }}</span>
                  <span class="text-muted-foreground">{{ t(`tickets.status.${linked.status}`) }}</span>
                </NuxtLink>
              </dd>
            </div>
          </dl>

          <div v-if="job.escalationReason" class="rounded-md border border-border p-4 text-sm" data-testid="fleet-job-escalation">
            <p class="font-medium">{{ t('fleet.jobs.detail.escalation') }}</p>
            <p class="whitespace-pre-wrap text-muted-foreground">{{ job.escalationReason }}</p>
          </div>
        </TabsContent>
        <TabsContent v-if="!configJob" value="analytics" class="space-y-5">
          <FleetJobAnalytics :slug="slug" :job-id="jobId" :reload-key="analyticsReload" />
        </TabsContent>
        <TabsContent value="timeline" class="space-y-5">
          <FleetJobTimeline :events="events" :has-more="moreEvents" :loading="loadingEvents" :log-attempts="logAttempts" :logs-href="logsHref" :error="eventsFailed" @load-more="loadMoreEvents" @retry="retryEvents" />
        </TabsContent>
      </Tabs>

      <ConfigPrDialog :open="regenOpen" mode="regenerate" :busy="busy" @update:open="regenOpen = $event" @submit="regenerate($event)" />

      <Dialog :open="confirmCancel" @update:open="confirmCancel = $event">
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{{ t('fleet.jobs.confirmCancel.title') }}</DialogTitle>
            <DialogDescription>{{ t('fleet.jobs.confirmCancel.body') }}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" @click="confirmCancel = false">{{ t('common.cancel') }}</Button>
            <Button variant="destructive" :disabled="busy" data-testid="fleet-job-cancel-confirm" @click="cancelJob()">{{ t('fleet.jobs.actions.cancel') }}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </template>
  </div>
</template>
