<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center gap-2" role="group" :aria-label="t('approvals.inbox.title')">
      <Button
        v-for="name in TABS"
        :key="name"
        size="sm"
        :variant="tab === name ? 'default' : 'ghost'"
        :aria-pressed="tab === name"
        :data-testid="`approvals-inbox-tab-${name}`"
        @click="selectTab(name)"
      >
        {{ t(`approvals.inbox.tabs.${name}`) }}
      </Button>
      <label class="ml-auto inline-flex min-h-10 cursor-pointer items-center gap-2 text-sm">
        <input v-model="mine" class="h-4 w-4 accent-primary" type="checkbox" data-testid="approvals-mine">
        {{ t('inbox.mine') }}
      </label>
    </div>

    <!-- US-004: the named focus successor for a pager click or a decision that removes its row.
         Rendered in every state — the pending, failed and forbidden branches are all reachable after
         an action that took the reader's control away, and the heading must be there when focus lands. -->
    <h2 id="approval-inbox-results-heading" tabindex="-1" class="text-sm font-medium text-muted-foreground">{{ t('approvals.inbox.resultsHeading') }}</h2>

    <p v-if="forbidden" class="text-sm text-muted-foreground" data-testid="approvals-inbox-forbidden">
      {{ t('approvals.inbox.forbidden') }}
    </p>
    <LoadingState v-else-if="pending" />
    <div v-else-if="loadFailed" class="space-y-3">
      <p class="text-sm text-status-rejected" data-testid="approvals-inbox-load-failed">{{ t('approvals.inbox.loadFailed') }}</p>
      <Button variant="outline" size="sm" data-testid="approvals-inbox-retry" @click="retry()">{{ t('common.retry') }}</Button>
    </div>
    <template v-else>
      <p v-if="stale" class="text-sm text-muted-foreground" data-testid="approvals-inbox-stale">{{ t('approvals.inbox.stale') }}</p>
      <EmptyState v-if="rows.length === 0" :message="t(`approvals.inbox.empty.${tab}`)" />
      <ul v-else class="divide-y divide-border rounded-lg border bg-card" data-testid="approvals-inbox-list">
        <li
          v-for="row in rows"
          :key="row.id"
          :data-testid="`approval-request-row-${row.id}`"
          :data-status="row.status"
          :data-linked="String(isLinked(row))"
        >
          <p v-if="isLinked(row)" class="px-3 pt-2 text-xs font-medium text-muted-foreground">
            {{ t('approvals.inbox.linked') }}
          </p>
          <button
            type="button"
            class="flex w-full flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-left text-sm hover:bg-muted/50"
            :id="`approval-request-summary-${row.id}`"
            :aria-expanded="openId === row.id"
            data-testid="approval-request-toggle"
            @click="toggle(row.id)"
          >
            <span class="min-w-0 flex-1 basis-52">
              <span class="block break-words font-medium" :title="row.permissionKey">{{ keyLabel(row.permissionKey) }}</span>
              <span v-if="row.actorType === 'USER' && row.actorId === userId" class="text-xs text-muted-foreground">{{ t('inbox.own') }}</span>
              <span v-else-if="row.onBehalfOfType === 'USER' && row.onBehalfOfId === userId" class="text-xs text-muted-foreground">{{ t('inbox.behalf') }}</span>
            </span>
            <span class="min-w-0 break-all text-xs text-muted-foreground" :title="t('approvals.inbox.row.requester')" data-testid="approval-request-requester">
              {{ requesterLabel(row) }}
            </span>
            <span class="min-w-0 break-all text-xs text-muted-foreground" :title="t('approvals.inbox.row.project')" data-testid="approval-request-project">
              {{ projectLabel(row) }}
            </span>
            <time
              class="text-xs text-muted-foreground"
              :datetime="row.createdAt"
              :title="t('approvals.inbox.row.requested')"
              data-testid="approval-request-created"
            >{{ dates.dateTime(row.createdAt) }}</time>
            <!-- R3-40: a dot per status, so Rejected and Executed no longer look the same. -->
            <span
              v-if="tab === 'all' || (isLinked(row) && row.status !== 'pending')"
              class="inline-flex items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-xs font-medium"
              :class="`approval-status-${row.status}`"
              :data-status="row.status"
              data-testid="approval-request-status"
            >
              <span class="h-2 w-2 rounded-full" :class="APPROVAL_STATUS_DOT[row.status]" aria-hidden="true" />
              {{ t(`approvals.inbox.status.${row.status}`) }}
            </span>
            <span
              v-if="secondsFor(row) !== null"
              class="font-mono text-xs"
              :class="secondsFor(row) === 0 ? 'text-status-rejected' : 'text-muted-foreground'"
              :title="t('approvals.inbox.row.expiresIn')"
              :aria-label="t('inbox.expiry', { time: countdownText(secondsFor(row) ?? 0) })"
              data-testid="approval-request-countdown"
            >{{ countdownText(secondsFor(row) ?? 0) }}</span>
            <ChevronDown class="ml-auto h-4 w-4 shrink-0 text-muted-foreground" :class="{ 'rotate-180': openId === row.id }" aria-hidden="true" />
          </button>
          <!-- US-003 renders the decide panel here for the open row; the detail it needs is already fetched. -->
          <div v-if="openId === row.id" class="border-t border-border px-3 py-3" data-testid="approval-request-detail">
            <LoadingState v-if="detailLoading" />
            <ApprovalsApprovalRequestPanel
              v-else-if="detail?.id === row.id"
              :request="detail"
              :user-id="userId"
              :busy="mutationBusy || verifying || stale"
              :project-slug="projectSlug ?? detail.projectSlug ?? null"
              :comment-drafts="commentDrafts"
              @decide="decide(row.id, $event)"
              @cancel="cancel(row.id)"
              @expired="onExpired(row.id)"
            />
            <!-- US-009 (02-01): the one re-read did not settle it. Repeating it is the reader's call. -->
            <div v-if="expiryRetry === detail?.id" class="mt-3">
              <Button variant="outline" size="sm" data-testid="approval-request-expiry-retry" @click="retryExpired(row.id)">
                {{ t('common.retry') }}
              </Button>
            </div>
          </div>
        </li>
      </ul>

      <div v-if="page > 1 || hasNext" class="flex items-center justify-end gap-2">
        <span class="mr-auto text-sm text-muted-foreground">{{ t('inbox.page', { page }) }}</span>
        <Button
          variant="outline"
          size="sm"
          :disabled="page <= 1"
          data-testid="approvals-inbox-prev"
          @click="goTo(page - 1, true)"
        >{{ t('approvals.inbox.pager.prev') }}</Button>
        <Button
          variant="outline"
          size="sm"
          :disabled="!hasNext"
          data-testid="approvals-inbox-next"
          @click="goTo(page + 1, true)"
        >{{ t('approvals.inbox.pager.next') }}</Button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * P3b US-002: the approval engine's inbox.
 *
 * Every row comes from the list answer alone — `ApprovalRequestSummaryDto` carries no `input`, `jobId`
 * or `details` — so a row shows its key label, its requester, its project and its countdown, and the
 * detail is fetched only for the row that opens. US-003 renders the panel in that detail region; US-004
 * adds the fleet-specific panels and the settled outcome there.
 *
 * The lookups a row's requester and project need belong to the page (member names on a project, admin
 * users and the project list globally), so the pages pass them in and a failed lookup only costs a name.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ChevronDown } from 'lucide-vue-next'
import { extractApiError } from '~/composables/useApi'
import { useApprovalCountdown } from '~/composables/useApprovalCountdown'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import type { DecideRequestBody } from '~/lib/approval-requests'
import { isForbidden } from '~/composables/useFleetBudgetPage'
import { createApprovalCommentDrafts } from '~/composables/useApprovalCommentDrafts'
import { APPROVAL_STATUS_DOT, REQUEST_TABS, requestExpired, requestKeyLabel, sortPendingRequests } from '~/lib/approval-requests'
import { useLocalDates } from '~/lib/local-dates'
import { focusById } from '~/lib/focus-target'
import type { ApprovalRequestDetail, ApprovalRequestSummary, RequestStatus, RequestTab } from '~/lib/approval-requests'
import { createDebouncer } from '~/lib/debounce'
import { countdownText, secondsLeft } from '~/lib/fleet-approvals'

const props = defineProps<{
  base: { kind: 'all' } | { kind: 'project'; slug: string; projectId: string }
  /** A user requester's name; null (or a missing lookup) falls back to the id. */
  nameOf?: (userId: string) => string | null
  /** A row's project label in the global inbox; the project inbox knows its own slug. */
  projectName?: (projectId: string) => string
}>()

/** The global inbox has no live channel (the engine publishes no event for a project-less request). */
const POLL_MS = props.base.kind === 'all' ? 15_000 : 30_000
const TABS = REQUEST_TABS
/** A burst of `approval_request` events on the project stream is one reload. */
const DEBOUNCE_MS = 300

const i18n = useI18n()
const { t, te } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const route = useRoute()
const router = useRouter()
const { requests, page, hasNext, list, get, decide: postDecision, cancel: postCancel } = useApprovalInbox()
const { user } = useAuth()
const userId = computed(() => user.value?.id ?? null)
const mutationBusy = ref(false)
const verifying = ref(false)
const { now } = useApprovalCountdown()
/**
 * web-ux-p2-fixes US-007: the per-request comment drafts of this inbox, handed to the panel so a
 * comment typed before collapsing a row is still there when it reopens, and gone once it settles.
 */
const commentDrafts = createApprovalCommentDrafts()

/** A request that is no longer pending has settled: its draft has nothing left to decide. */
function forgetSettledDraft(id: string, status: RequestStatus): void {
  if (status !== 'pending') commentDrafts.clear(id)
}

/** Every listed request that is no longer pending drops its draft (a failed read never reaches here). */
function forgetSettledListDrafts(rows: readonly ApprovalRequestSummary[]): void {
  for (const row of rows) forgetSettledDraft(row.id, row.status)
}

const tab = ref<RequestTab>('pending')
const mine = ref(false)
const pending = ref(true)
const loaded = ref(false)
const loadFailed = ref(false)
const stale = ref(false)
const forbidden = ref(false)
/**
 * US-004: the named focus successor of the control an intentional action removes, focused once the
 * reload that action caused has settled. Only the pager and a decision set it — a poll or a live
 * refresh never moves the keyboard.
 */
const focusAfterReload = ref<{ kind: 'heading' } | { kind: 'decision'; requestId: string } | null>(null)

/** The request the URL names, if it names one: `id` is this page's one query entry. */
function queryId(): string | null {
  const id = route.query.id
  return typeof id === 'string' && id !== '' ? id : null
}

/** The open row, from the route on first paint (a notification links `/approvals?id=…`). */
const openId = ref<string | null>(queryId())
/** GET /approvals/:id of the open row: what US-003's panel renders. */
const detail = ref<ApprovalRequestDetail | null>(null)
const detailLoading = ref(false)
/**
 * The id whose detail is still a write's own answer rather than the engine's enriched read: a decide
 * or cancel answer carries no `details` block, so a settled bash delivery state or budget re-queue
 * result only arrives on the read that follows it. When that read fails the panel is left without
 * its outcome, and the list will not announce the change again — a settled request drops off Pending,
 * and on All it keeps the status it already had — so the miss is remembered and retried on its own.
 */
const detailNeedsEnrichment = ref<string | null>(null)
/**
 * US-009 (02-01): the open request whose expiry has already been re-read. The panel reports a
 * deadline that has run out once, but a second report for the same request — a re-mounted panel, a
 * late re-read — must never become a second automatic read.
 */
const expiryReread = ref<string | null>(null)
/**
 * US-009: the open request the one re-read has not settled — still pending and still expired, or the
 * read failed and kept the detail it had. Its Retry button is on screen while that is true; the
 * answer of any later read (a retry, a refresh) moves this without a flag of its own to keep in step.
 */
const expiryRetry = computed<string | null>(() => {
  const id = openId.value
  if (id === null || expiryReread.value !== id || verifying.value) return null
  const shown = detail.value
  if (shown?.id !== id) return null
  return requestExpired(shown, now.value.getTime()) ? id : null
})

const projectId = props.base.kind === 'project' ? props.base.projectId : undefined
/** Prefer the resolved project route. Global detail can also supply the job’s project slug. */
const projectSlug = props.base.kind === 'project' ? props.base.slug : null

/**
 * The open row when the loaded page does not hold it — a link into `/approvals?id=…` may name a request
 * the current Pending page does not list, and its detail must still be shown.
 */
const linkedRow = computed<ApprovalRequestSummary | null>(() => {
  const open = detail.value
  if (open === null || openId.value !== open.id) return null
  return requests.value.some((row) => row.id === open.id) ? null : open
})

/**
 * The rows on screen: the pending page in expiry order (those decisions run out first), with a linked
 * open request pinned above them when the page does not carry it.
 */
const rows = computed<ApprovalRequestSummary[]>(() => {
  const listed = tab.value === 'pending' ? sortPendingRequests(requests.value) : requests.value
  return linkedRow.value === null ? listed : [linkedRow.value, ...listed]
})

const isLinked = (row: ApprovalRequestSummary): boolean => linkedRow.value?.id === row.id

const keyLabel = (key: string): string => requestKeyLabel(t, te, key)

/** R3-40: the API names the requester; the page's own lookup and then the id are fallbacks for an unresolved one. */
const requesterLabel = (row: ApprovalRequestSummary): string =>
  row.actorName ?? (row.actorType === 'USER' ? props.nameOf?.(row.actorId) : null) ?? row.actorId

/** A project-less request is the only one with no project to name; the API's slug comes first (R3-40). */
const projectLabel = (row: ApprovalRequestSummary): string => {
  if (row.projectId === null) return t('approvals.inbox.noProject')
  if (props.base.kind === 'project') return props.base.slug
  return row.projectSlug ?? props.projectName?.(row.projectId) ?? row.projectId
}

/** The countdown of a pending row; a settled row has none to run. */
const secondsFor = (row: ApprovalRequestSummary): number | null =>
  row.status === 'pending' ? secondsLeft(row.expiresAt, now.value) : null

/** `id` is the inbox's one query entry: everything else on the URL belongs to whoever linked here. */
function writeQuery(id: string | null): void {
  const rest = Object.fromEntries(Object.entries(route.query).filter(([key]) => key !== 'id'))
  void router.replace({ query: id === null ? rest : { ...rest, id } })
}

let latestDetail = 0
async function loadDetail(id: string): Promise<void> {
  const call = ++latestDetail
  verifying.value = false
  expiryReread.value = null
  detailLoading.value = true
  try {
    const fetched = await get(id)
    if (call !== latestDetail || openId.value !== id) return
    if (projectId && fetched.projectId !== projectId) {
      toast.error(t('inbox.wrongProject'))
      closeRow()
      return
    }
    detail.value = fetched
    detailNeedsEnrichment.value = null
    forgetSettledDraft(id, fetched.status)
  } catch (err: unknown) {
    if (call !== latestDetail || openId.value !== id) return
    toast.error(extractApiError(err))
    closeRow()
  } finally {
    if (call === latestDetail) detailLoading.value = false
  }
}

/** Nothing is open: no detail, no query entry, and no enrichment left to chase. */
function closeRow(): void {
  latestDetail++
  detailLoading.value = false
  verifying.value = false
  openId.value = null
  detail.value = null
  detailNeedsEnrichment.value = null
  expiryReread.value = null
  writeQuery(null)
}

function isConflict(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const value = error as { code?: unknown; statusCode?: unknown; status?: unknown }
  return value.code === 409 || value.statusCode === 409 || value.status === 409
}

/**
 * Re-reads the open row's detail and keeps the answer only if that row is still the open one.
 *
 * A decide or cancel answer is the request **without** its engine `details` block (the API enriches
 * that on read only), so storing it as the detail threw away what the panel needs next: a settled
 * budget's re-queue results, a bash answer's delivery state. The decision is on record either way, so
 * a failed re-read keeps `fallback` (the mutation's own answer) instead of toasting a second error.
 */
async function refreshedDetail(id: string, fallback: ApprovalRequestDetail | null): Promise<void> {
  const call = ++latestDetail
  try {
    const fetched = await get(id)
    if (call !== latestDetail || openId.value !== id) return
    detail.value = fetched
    detailNeedsEnrichment.value = null
    forgetSettledDraft(id, fetched.status)
  } catch {
    // Intentional: the write landed; only the enriched block is missing. The write's own answer stays
    // on screen and the miss is remembered, so a later reload re-reads it (see reconcileOpenRow).
    if (call !== latestDetail || openId.value !== id) return
    if (fallback !== null) {
      detail.value = fallback
      forgetSettledDraft(id, fallback.status)
    }
    detailNeedsEnrichment.value = id
  }
}

/**
 * US-009 (02-01): re-read one request whose deadline the panel's countdown has run past.
 *
 * The answer decides what is left to do, with no state of its own: a settled request renders as
 * settled with nothing to decide, and one the engine still answers as pending and expired keeps the
 * panel's checking copy and puts the Retry button on screen (see `expiryRetry`). The read is made
 * once per `expiryReread` id; Retry is the reader's own repeat and is never triggered by the clock.
 *
 * A failed read keeps the detail that is already on screen: the panel still shows a real request,
 * and the miss is stated by that Retry button rather than by a toast of its own.
 */
async function rereadExpired(id: string): Promise<void> {
  if (id !== openId.value || detail.value?.id !== id) return
  const call = ++latestDetail
  verifying.value = true
  try {
    const fetched = await get(id)
    if (call !== latestDetail || openId.value !== id) return
    detail.value = fetched
    detailNeedsEnrichment.value = null
    forgetSettledDraft(id, fetched.status)
  } catch {
    // Intentional: a failed re-read keeps the detail that is on screen — the last one that answered,
    // whose expired guard still withholds every decision. Retry is how the reader asks again.
  } finally {
    if (call === latestDetail) verifying.value = false
  }
}

/** The panel saw the open request run out of time: the one automatic re-read per opened request. */
async function onExpired(id: string): Promise<void> {
  if (expiryReread.value === id) return
  expiryReread.value = id
  await rereadExpired(id)
}

/** Retry below an expired request: repeat the read the reader asked to see again. */
function retryExpired(id: string): void {
  void rereadExpired(id)
}

/**
 * A reload answers each row's status, and the open row can settle while it is on screen — another
 * approver, a timeout, the job ending first. Its detail is then stale (decide controls on a settled
 * request), so it is re-read when the listed status moves. A failed re-read keeps what is shown: a
 * background refresh must never blank the panel.
 *
 * The listed status is not enough on its own for a request this caller just decided: the write's own
 * answer already carries the settled status, so a missing enrichment (above) is re-read here too,
 * whether or not the list still holds the row at all.
 */
async function reconcileOpenRow(): Promise<void> {
  const id = openId.value
  if (id === null || detailLoading.value || mutationBusy.value) return
  const shown = detail.value
  if (shown?.id !== id) return
  const listed = requests.value.find((row) => row.id === id)
  const needsEnrichment = detailNeedsEnrichment.value === id
  const statusMoved = listed !== undefined && shown.status !== listed.status
  const missingPending = !listed && shown.status === 'pending'
  if (!needsEnrichment && !statusMoved && !missingPending && !verifying.value) return
  const call = ++latestDetail
  verifying.value = true
  try {
    const fetched = await get(id)
    if (call !== latestDetail || openId.value !== id) return
    verifying.value = false
    detail.value = fetched
    detailNeedsEnrichment.value = null
    forgetSettledDraft(id, fetched.status)
  } catch {
    // A stale panel must not allow another decision while the next refresh retries.
    if (call === latestDetail && openId.value === id) stale.value = true
  }
}

async function recoverMutation(id: string, error: unknown): Promise<void> {
  toast.error(extractApiError(error))
  if (id === openId.value) await loadDetail(id)
  if (isConflict(error)) await reload()
}

async function decide(id: string, body: DecideRequestBody): Promise<void> {
  if (mutationBusy.value || stale.value || verifying.value || id !== openId.value) return
  mutationBusy.value = true
  try {
    const updated = await postDecision(id, body)
    forgetSettledDraft(id, updated.status)
    if (openId.value === id) await refreshedDetail(id, updated)
    if (!unmounted) {
      focusAfterReload.value = { kind: 'decision', requestId: id }
      liveReload.trigger()
    }
  } catch (error: unknown) {
    await recoverMutation(id, error)
  } finally {
    mutationBusy.value = false
  }
}

async function cancel(id: string): Promise<void> {
  if (mutationBusy.value || stale.value || verifying.value || id !== openId.value) return
  mutationBusy.value = true
  try {
    const updated = await postCancel(id)
    forgetSettledDraft(id, updated.status)
    if (openId.value === id) await refreshedDetail(id, updated)
    if (!unmounted) liveReload.trigger()
  } catch (error: unknown) {
    await recoverMutation(id, error)
  } finally {
    mutationBusy.value = false
  }
}

/** The newest `reload` call: an older one that settles late must not touch what the newer one shows. */
let latestReloadId = 0
/** Set on leave: a deadline that fires later must not toast on, or write state for, a page that is gone. */
let unmounted = false

async function reload(): Promise<void> {
  const id = ++latestReloadId
  let failed = false
  try {
    await list({ tab: tab.value, projectId, page: page.value, mine: mine.value || undefined })
    if (id !== latestReloadId || unmounted) return
    if (!requests.value.length && page.value > 1) {
      page.value = 1
      return reload()
    }
    loaded.value = true
    loadFailed.value = false
    stale.value = false
    forgetSettledListDrafts(requests.value)
  } catch (err: unknown) {
    if (id !== latestReloadId || unmounted) return
    failed = true
    if (isForbidden(err)) {
      // A refusal is not a transient failure: nothing to poll for.
      forbidden.value = true
      polling.stop()
    } else if (loaded.value) {
      // The rows already on screen stay: a failed refresh is a stale list, not an empty one.
      stale.value = true
    } else {
      loadFailed.value = true
      toast.error(extractApiError(err))
    }
  } finally {
    // Only the newest call may end the loading state, and every call ends: `list` has a deadline.
    if (id === latestReloadId && !unmounted) pending.value = false
  }
  if (!failed) await reconcileOpenRow()
  await focusSuccessor(id)
}

/**
 * US-004: moves focus to the named successor of the control the reload's action removed.
 *
 * The decided row is named only while the page still lists it: once it leaves Pending the row's
 * toggle is either not on screen or no longer the result the reader acted on, so the results
 * heading takes the focus. The attributes are rendered first — the reload changed both the pager
 * and the list.
 */
async function focusSuccessor(id: number): Promise<void> {
  const next = focusAfterReload.value
  if (next === null || id !== latestReloadId || unmounted) return
  focusAfterReload.value = null
  await nextTick()
  if (next.kind === 'decision' && requests.value.some((row) => row.id === next.requestId)) {
    focusById(`approval-request-summary-${next.requestId}`)
    return
  }
  focusById('approval-inbox-results-heading')
}

/** Retry from the error state: back to Loading until this attempt answers or runs out of time. */
async function retry(): Promise<void> {
  loadFailed.value = false
  pending.value = true
  await reload()
}

async function toggle(id: string): Promise<void> {
  if (openId.value === id) {
    closeRow()
    return
  }
  openId.value = id
  detail.value = null
  detailNeedsEnrichment.value = null
  writeQuery(id)
  await loadDetail(id)
}

function selectTab(name: RequestTab): void {
  tab.value = name
}

function goTo(next: number, focusResults = false): void {
  if (openId.value !== null) closeRow()
  pending.value = true
  loaded.value = false
  page.value = next
  // US-004: a pager click removes its own button; a tab change keeps the tab the reader pressed.
  if (focusResults) focusAfterReload.value = { kind: 'heading' }
  void reload()
}

// A new tab is a new list: page 1 of it.
watch([tab, mine], () => goTo(1))

/**
 * The URL is this page's one pointer to the open row, and it moves while the page is open: a
 * notification for another request (the toast links `/approvals?id=…`), and the browser's back and
 * forward buttons. Reading it only at setup left the panel on the previous request — decide controls
 * on a request the URL no longer named. A row this component opened or closed itself already agrees
 * with the URL, so that case is skipped rather than fetched twice.
 */
watch(queryId, (id) => {
  if (id === openId.value) return
  latestDetail++
  detailLoading.value = false
  verifying.value = false
  openId.value = id
  detail.value = null
  detailNeedsEnrichment.value = null
  expiryReread.value = null
  if (id !== null) void loadDetail(id)
})

// Declared after reload, which it runs; reload only reaches `polling` when it is called.
const polling = useVisiblePolling(reload, POLL_MS)
const liveReload = createDebouncer(() => { void reload() }, DEBOUNCE_MS)

onMounted(() => {
  void polling.runNow()
  polling.start()
  if (openId.value !== null) void loadDetail(openId.value)
})
onBeforeUnmount(() => {
  unmounted = true
  latestDetail++
  polling.stop()
  liveReload.cancel()
})
if (props.base.kind === 'project') {
  // The engine publishes a request's transitions to its project's stream; a burst of them is one reload.
  useProjectEvents(props.base.slug, {
    onApprovalRequest: () => liveReload.trigger(),
    onResync: () => liveReload.trigger(),
  })
}
</script>
