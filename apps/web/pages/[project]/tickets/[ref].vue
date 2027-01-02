<script setup lang="ts">
import type { TicketHistoryEntry } from '~/lib/ticket-feed'
import { computed, reactive, ref as vueRef, onMounted, onBeforeUnmount, watch } from 'vue'
import TicketHeader from '~/components/TicketHeader.vue'
import TicketActivity from '~/components/TicketActivity.vue'
import TicketProperties from '~/components/TicketProperties.vue'
import TicketFleetRuns from '~/components/TicketFleetRuns.vue'
import TicketMocks from '~/components/TicketMocks.vue'
import TicketWatchButton from '~/components/TicketWatchButton.vue'
import { isLinkableTicket, ticketDispatchQuery } from '~/lib/fleet-ticket-links'
import { safePrUrl } from '~/lib/fleet-jobs'
import { readyPlan, stepForStatus, ticketFixHref, ticketNextStepHref, ticketThreadSpecPublished } from '~/lib/ticket-next-step'
import { useTicketNextStep } from '~/composables/useTicketNextStep'
import { createDebouncer } from '~/lib/debounce'
import { apiPath } from '~/lib/api-path'
import { isNotFoundError } from '~/lib/not-found'
import { pendingApproval, inboxHref } from '~/lib/approval-requests'
import { extractApiError } from '~/composables/useApi'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'

definePageMeta({ layout: 'default' })

interface Assignee {
  kind: 'user' | 'agent'
  id: string
  name: string
}

interface TicketLink {
  id: string
  ticketId: string
  url: string
  provider: string
  externalRef: string | null
  createdAt: string
  prState?: string | null
  prNumber?: number | null
  prUpdatedAt?: string | null
  linkType?: string
  title?: string
  source?: string
  jobId?: string | null
}

interface Ticket {
  id: string
  ref: string
  title: string
  description?: string | null
  type: 'BUG' | 'ENHANCEMENT' | 'TASK' | 'QUESTION'
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
  status: 'CREATED' | 'VERIFIED' | 'IN_PROGRESS' | 'VERIFY_FIX' | 'CLOSED' | 'REJECTED'
  assignee?: Assignee | null
  allowedActions?: Array<'verify' | 'start' | 'fix' | 'verify-fix' | 'reject' | 'stop' | 'close'>
  createdAt: string
  gitRefFile?: string | null
  gitRefLine?: number | null
  gitRefUrl?: string | null
  externalVcsUrl?: string | null
  links?: TicketLink[]
  labels?: Array<{ id: string; name: string; color: string }>
  [key: string]: unknown
}

const route = useRoute()
const { t } = useI18n()

const slug = route.params.project as string
const ref = route.params.ref as string

const { $api } = useApi()
const toast = useAppToast()

const { data: ticketData, pending, error, refresh } = useAsyncData(
  `ticket-${slug}-${ref}`,
  async () => {
    try {
      return await $api.get(apiPath`/projects/${slug}/tickets/${ref}`) as Ticket
    }
    catch (err: unknown) {
      if (isNotFoundError(err)) return null
      throw err
    }
  },
)

const { data: ticketLinksData, error: linksError } = useAsyncData(
  `ticket-links-${slug}-${ref}`,
  () => $api.get(apiPath`/projects/${slug}/tickets/${ref}/links`) as Promise<TicketLink[]>,
)

interface Label {
  id: string
  name: string
  color: string
}

const { data: allLabelsData } = useAsyncData(
  `labels-for-ticket-${slug}`,
  () => $api.get(apiPath`/projects/${slug}/labels`) as Promise<Label[]>,
)

const ticket = computed(() => ticketData.value ?? null)
const ticketNotFound = computed(() => !pending.value && !error.value && ticketData.value === null)
const pageTitle = computed(() => {
  if (ticket.value) return `${ticket.value.ref} ${ticket.value.title} · Koda`
  if (ticketNotFound.value) return `${t('tickets.notFound.title')} · Koda`
  return `${ref} · Koda`
})
useHead(() => ({ title: pageTitle.value }))

// Track 1 Slice 5: live updates for the open ticket. Never refresh(): it flips
// `pending`, which swaps the page for LoadingState and unmounts an open edit form.
const LIVE_RELOAD_DEBOUNCE_MS = 300
const ticketDeleted = vueRef(false)
/**
 * US-006: the unsaved title and description an open edit held when the ticket was deleted. They stay
 * on screen as copyable read-only text: the drafts are kept, never reset, and no Save is offered.
 */
const deletedDraft = vueRef<{ title: string; description: string } | null>(null)
const { data: liveComments } = useNuxtData(`comments-${slug}-${ref}`)

async function reloadTicketSilently() {
  try {
    ticketData.value = await ($api.get(apiPath`/projects/${slug}/tickets/${ref}`) as Promise<Ticket>)
  }
  catch {
    // The next live event or a resync retries.
  }
}

async function reloadCommentsSilently() {
  try {
    liveComments.value = await $api.get(apiPath`/projects/${slug}/tickets/${ref}/comments`)
  }
  catch {
    // The next live event or a resync retries.
  }
}

let linksRequest = 0
const linksFailed = vueRef<boolean | null>(null)
const missingLinks = computed(() => linksFailed.value ?? !!linksError?.value)
async function reloadLinksSilently() {
  const request = ++linksRequest
  try {
    const links = await ($api.get(apiPath`/projects/${slug}/tickets/${ref}/links`) as Promise<TicketLink[]>)
    if (request !== linksRequest) return
    linksFailed.value = false
    ticketLinksData.value = links
  }
  catch {
    if (request !== linksRequest) return
    linksFailed.value = true
    void refreshWork()
  }
}

// R3-16: the ticket's history for the Activity feed. Client-only and best effort: a failed read leaves the
// feed with comments and PR links only, never an error on the page.
const { data: ticketHistoryData } = useAsyncData<TicketHistoryEntry[]>(
  `ticket-history-${slug}-${ref}`,
  () => $api.get(apiPath`/projects/${slug}/tickets/${ref}/history`) as Promise<TicketHistoryEntry[]>,
  { server: false, lazy: true, default: () => [] },
)
const ticketHistory = computed(() => ticketHistoryData.value ?? [])

async function reloadHistorySilently() {
  try {
    ticketHistoryData.value = await ($api.get(apiPath`/projects/${slug}/tickets/${ref}/history`) as Promise<TicketHistoryEntry[]>)
  }
  catch {
    // The next live event or a resync retries.
  }
}

async function reloadLabelsSilently() {
  try {
    allLabelsData.value = await ($api.get(apiPath`/projects/${slug}/labels`) as Promise<Label[]>)
  }
  catch {
    // The next live event or a resync retries.
  }
}

const liveTicketReload = createDebouncer(() => { void reloadTicketSilently() }, LIVE_RELOAD_DEBOUNCE_MS)
onBeforeUnmount(() => liveTicketReload.cancel())

useProjectEvents(slug, {
  onEvent: (event) => {
    if (!ticket.value || event.ticketId !== ticket.value.id) return
    if (event.action === 'deleted') {
      ticketDeleted.value = true
      // US-006: the open edit ends here (no Save may be left behind), and what was typed stays readable.
      if (editState.isEditing) {
        deletedDraft.value = { title: editState.title, description: editState.description }
        editState.isEditing = false
      }
      return
    }
    liveTicketReload.trigger()
    // Any ticket event may have changed the comment thread (transitions create
    // a VERIFICATION/FIX_REPORT/REVIEW comment), so reload it unconditionally.
    void reloadCommentsSilently()
    // C9 P5: fleet PR links arrive as TICKET_UPDATED.
    void reloadLinksSilently()
    void reloadHistorySilently()
  },
  onResync: () => {
    if (ticketDeleted.value) return
    liveTicketReload.trigger()
    void reloadCommentsSilently()
    void reloadLinksSilently()
    void reloadHistorySilently()
  },
})

const ticketLinks = computed(() => ticketLinksData.value ?? [])
const allLabels = computed(() => allLabelsData.value ?? [])

const heldRequests = useHeldRequests()
const editHoldKey = `ticket.update:${slug}/${ref}`
const editHold = vueRef(heldRequests.held(editHoldKey))
let editBaseline: Pick<Ticket, 'title' | 'description' | 'priority' | 'type'> | null = null

const editState = reactive({
  isEditing: false,
  title: '',
  description: '',
  priority: 'MEDIUM' as 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW',
  type: 'BUG' as Ticket['type'],
})

function startEdit() {
  if (!ticket.value || ticketDeleted.value || !canEditTicket.value) return
  editState.title = ticket.value.title
  editState.description = ticket.value.description ?? ''
  editState.priority = ticket.value.priority
  editState.type = ticket.value.type
  editBaseline = { title: ticket.value.title, description: ticket.value.description ?? '', priority: ticket.value.priority, type: ticket.value.type }
  editState.isEditing = true
}

function cancelEdit() {
  editState.isEditing = false
}

async function saveEdit() {
  // US-006: a deleted ticket takes no update, and no key means no update — neither is ever sent.
  if (!ticket.value || !editBaseline || ticketDeleted.value || !canEditTicket.value) return
  const body: Partial<Pick<Ticket, 'title' | 'description' | 'priority' | 'type'>> = {}
  for (const key of ['title', 'description', 'priority', 'type'] as const) {
    const value = key === 'description' ? editState.description : editState[key]
    if (value !== editBaseline[key]) body[key] = value as never
  }
  if (Object.keys(body).length === 0) {
    editState.isEditing = false
    return
  }
  const fingerprint = requestFingerprint(body)
  if (heldRequests.isHeld(editHoldKey, fingerprint)) return
  try {
    const answer = await $api.patch<unknown>(apiPath`/projects/${slug}/tickets/${ref}`, body)
    if (pendingApproval(answer, 'ticket.update')) {
      const hold = { requestId: answer.id, fingerprint }
      heldRequests.hold(editHoldKey, hold)
      editHold.value = hold
      toast.success(t('tickets.toast.updatePendingApproval', { id: answer.id }))
      return
    }
    await refresh()
    editState.isEditing = false
    toast.success(t('tickets.toast.updated'))
  } catch (error: unknown) {
    toast.error(extractApiError(error))
  }
}

// Controls follow the caller's permission keys in THIS project (the API decides; this only avoids
// offering actions that would 403). `useProjectPermissions` is SSR-friendly, so the gates are
// populated before hydration — no flash of "no controls" → "controls appear" on first paint — and a
// pending or failed fetch leaves every key absent, which hides the control (fail closed).
const { permissions, pending: permissionsPending } = useProjectPermissions(slug)
const { step: ticketStep, runs, threads, loading: workLoading, failed: workFailed, load: loadTicketStep } = useTicketNextStep(slug, ref)
const canViewJob = computed(() => permissions.value.has('fleet.job.read'))
/** US-006: the ticket edit and its E shortcut follow the key the ticket PATCH route requires. */
const canEditTicket = computed(() => permissions.value.has('ticket.update'))
/** US-006: the new-comment composer follows the key the comment POST route requires. */
const canComment = computed(() => permissions.value.has('comment.create'))
/** US-006: a deleted ticket is a read-only snapshot — every write path is withdrawn. */
const ticketWritable = computed(() => !ticketDeleted.value)
const changes = computed(() => ticketLinks.value.filter(link => link.prNumber != null && safePrUrl(link.url)))
const views = computed(() => [
  { key: 'runs', count: runs.value.length },
  { key: 'threads', count: threads.value.length },
  { key: 'changes', count: changes.value.length },
].filter(view => view.count))
const selectedView = vueRef('')
const workView = computed(() => views.value.find(view => view.key === selectedView.value)?.key ?? views.value[0]?.key)

const canReadRuns = computed(() => permissions.value.has('fleet.ticket-job.read'))
const canReadThreads = computed(() => permissions.value.has('thread.read'))
const canAssign = computed(() => permissions.value.has('ticket.assign'))
const canLabel = computed(() => permissions.value.has('ticket.label.assign'))
const canUnlabel = computed(() => permissions.value.has('ticket.label.remove'))
const canLink = computed(() => permissions.value.has('ticket.link.add'))
const canDelete = computed(() => permissions.value.has('ticket.delete'))
// C9 §3: unlinking a fleet run and dispatching a job are two separate keys.
const canUnlinkFleetRun = computed(() => permissions.value.has('fleet.ticket-job.unlink'))
const canDispatch = computed(() => permissions.value.has('fleet.job.dispatch'))
const canCreateThread = computed(() => permissions.value.has('thread.create'))

// C9 §4 (D461, P2): Dispatch needs `fleet.job.dispatch`, a fleet repo in the project, and an open
// ticket.
const hasFleetRepo = vueRef(false)

async function loadFleetRepoFlag(allowed: boolean): Promise<void> {
  if (!allowed || hasFleetRepo.value) return
  try {
    const page = await $api.get<{ records?: unknown[] }>(apiPath`/projects/${slug}/fleet/repos`, { query: { size: '1' } })
    hasFleetRepo.value = (page.records ?? []).length > 0
  }
  catch {
    // No button: dispatching still works from the fleet pages.
  }
}

// Client-only: the keys may resolve after mount, and the button is not worth a server round trip.
onMounted(() => {
  watch(canDispatch, loadFleetRepoFlag, { immediate: true })
})

const dispatchHref = computed(() => {
  const current = ticket.value
  if (!current || !canDispatch.value || !hasFleetRepo.value || !isLinkableTicket(current.status)) return null
  if (ticketDeleted.value) return null
  return { path: `/${slug}/fleet/dispatch`, query: ticketDispatchQuery(current, readyPlan(runs.value)) }
})

const nextStep = computed(() => {
  const current = ticket.value
  let step = current ? stepForStatus(current.status, ticketStep.value) : null
  if (!current || !step || missingLinks.value || ticketDeleted.value) return null
  if ('jobId' in step) {
    if (!canViewJob.value) return null
    return { hintKey: `fleet.tickets.hint.${step.kind}`, labelKey: `fleet.tickets.next.${step.kind}`, href: ticketNextStepHref(step, slug, current.ref) }
  }
  if (!isLinkableTicket(current.status)) return null

  // Thread owners still confirm on the thread page. Readers can always inspect it.
  if (step.kind === 'plan' && (!canDispatch.value || !permissions.value.has('thread.plan'))) {
    step = { kind: 'openThread', threadId: step.threadId }
  }
  if (step.kind === 'implement' && step.threadId && (!canDispatch.value || !permissions.value.has('thread.run'))) {
    step = { kind: 'openThread', threadId: step.threadId }
  }
  const allowed = step.kind === 'writeSpec'
    ? canCreateThread.value
    : step.kind === 'openThread' || step.kind === 'plan' || (step.kind === 'implement' && step.threadId !== null)
      ? permissions.value.has('thread.read')
      : canDispatch.value && hasFleetRepo.value
  if (!allowed) return null

  return {
    hintKey: `fleet.tickets.hint.${step.kind}`,
    labelKey: `fleet.tickets.next.${step.kind}`,
    href: ticketNextStepHref(step, slug, current.ref),
    ...(step.kind === 'review' ? { fixHref: ticketFixHref(step, slug) } : {}),
  }
})

function refreshWork() {
  if (permissionsPending.value) return loadTicketStep([], { runs: false, threads: false })
  return loadTicketStep(ticketLinks.value, { runs: canReadRuns.value, threads: canReadThreads.value })
}

onMounted(() => {
  watch([ticketLinks, canReadRuns, canReadThreads, permissionsPending], refreshWork, { immediate: true })
})

async function refetchAll() {
  // Silent reloads: refresh() would flip `pending` and swap the page for
  // LoadingState, unmounting the properties rail mid-interaction.
  // R3-16: the caller's own transition or assignment shows in the feed even if the live stream lags.
  await Promise.all([reloadTicketSilently(), reloadLinksSilently(), reloadLabelsSilently(), reloadHistorySilently()])
}

async function onTransition() {
  toast.success(t('tickets.toast.updated'))
  await refetchAll()
}

/**
 * web-ux-p2-fixes US-007: Escape cancels the ticket edit only when the key came from one of the
 * ticket's own editors (the title or the description, marked `data-ticket-editor`). An Escape in
 * the comment composer belongs to the composer, not the ticket edit.
 */
function isTicketEditorTarget(target: EventTarget | null): boolean {
  const element = target as { closest?: (selector: string) => unknown } | null
  if (element === null || typeof element.closest !== 'function') return false
  return element.closest('[data-ticket-editor]') !== null
}

function onPageKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && editState.isEditing && isTicketEditorTarget(event.target)) {
    cancelEdit()
    return
  }
  const target = event.target as HTMLElement | null
  if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return
  if ((event.key === 'e' || event.key === 'E') && !editState.isEditing && ticket.value && canEditTicket.value && ticketWritable.value) {
    event.preventDefault()
    startEdit()
  }
}

onMounted(() => window.addEventListener('keydown', onPageKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onPageKeydown))
</script>

<template>
  <div>
    <LoadingState v-if="pending" />
    <ErrorState v-else-if="error" @retry="refresh()" />
    <NotFoundState
      v-else-if="ticketNotFound"
      :title="t('tickets.notFound.title')"
      :body="t('tickets.notFound.body', { ref })"
      :back-to="`/${slug}`"
      :back-label="t('tickets.notFound.back')"
    />
    <div v-else-if="ticket" class="grid grid-cols-1 gap-6 lg:grid-cols-3 lg:grid-rows-[auto_1fr] lg:items-start">
      <div class="min-w-0 space-y-4 lg:col-span-2 lg:col-start-1 lg:row-start-1">
        <div
          v-if="ticketDeleted"
          role="status"
          data-testid="ticket-deleted-notice"
          class="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm text-status-rejected"
        >
          <p>{{ t('tickets.live.deletedReadOnly') }}</p>
          <NuxtLink :to="`/${slug}`" class="text-link underline">{{ t('tickets.live.backToBoard') }}</NuxtLink>
        </div>
        <TicketHeader
          :ticket="ticket"
          :editing="editState.isEditing"
          :edit-title="editState.title"
          :edit-priority="editState.priority"
          :edit-type="editState.type"
          :can-edit="canEditTicket && ticketWritable"
          :read-only-title="deletedDraft?.title ?? null"
          :dispatch-href="dispatchHref"
          :next-step="nextStep"
          @start-edit="startEdit"
          @cancel-edit="cancelEdit"
          @save="saveEdit"
          @update:edit-title="editState.title = $event"
          @update:edit-priority="editState.priority = $event"
          @update:edit-type="editState.type = $event"
        />
        <div v-if="editHold" role="status" class="rounded-md border border-border p-3 text-sm">
          {{ t('tickets.toast.updatePendingApproval', { id: editHold.requestId }) }}
          <NuxtLink :to="inboxHref(slug, editHold.requestId)" class="text-link underline">{{ t('approvals.inbox.title') }}</NuxtLink>
        </div>
        <div v-if="workFailed || missingLinks" class="flex flex-wrap items-center gap-2 text-sm" role="status">
          {{ t('fleet.tickets.work.error') }}
          <button type="button" class="text-link underline" :disabled="workLoading" @click="missingLinks ? reloadLinksSilently() : refreshWork()">{{ t('fleet.tickets.work.retry') }}</button>
        </div>
        <h2 v-if="views.length === 1 && views[0]" class="text-sm font-medium text-muted-foreground">
          {{ t(`fleet.tickets.work.${views[0].key}`) }} ({{ views[0].count }})
        </h2>
        <div v-else-if="views.length > 1" class="flex flex-wrap gap-1 border-b" role="group" :aria-label="t('fleet.tickets.work.title')">
          <button
            v-for="view in views"
            :key="view.key"
            type="button"
            class="inline-flex min-h-10 items-center gap-2 border-b-2 px-2 text-sm font-medium"
            :class="workView === view.key ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'"
            :aria-pressed="workView === view.key"
            :data-testid="`ticket-view-${view.key}`"
            @click="selectedView = view.key"
          >
            {{ t(`fleet.tickets.work.${view.key}`) }}
            <span class="rounded bg-muted px-1.5 text-xs tabular-nums">{{ view.count }}</span>
          </button>
        </div>
        <ul v-if="workView === 'threads'" class="max-h-64 divide-y overflow-y-auto rounded-lg border text-sm">
          <li v-for="thread in threads" :key="thread.id">
            <NuxtLink :to="`/${slug}/threads/${thread.id}`" class="flex flex-wrap items-center justify-between gap-2 px-3 py-3 hover:bg-muted">
              <span class="break-all text-link">{{ thread.title || thread.id }}</span>
              <span v-if="thread.status === 'ARCHIVED'" class="text-xs text-muted-foreground">{{ t('fleet.tickets.work.archived') }}</span>
              <span v-else-if="ticketThreadSpecPublished(thread)" class="text-xs text-muted-foreground">{{ t('fleet.tickets.work.published') }}</span>
            </NuxtLink>
          </li>
        </ul>
        <ul v-if="workView === 'changes'" class="max-h-64 divide-y overflow-y-auto rounded-lg border text-sm">
          <li v-for="link in changes" :key="link.id" class="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
            <a :href="link.url" target="_blank" rel="noopener noreferrer" class="break-all text-link hover:underline">#{{ link.prNumber }} · {{ link.title || link.url }}</a>
            <span v-if="link.prState" class="text-xs text-muted-foreground">{{ t(`tickets.pr.status.${link.prState}`) }}</span>
          </li>
        </ul>
        <TicketFleetRuns
          :hidden="workView !== 'runs'"
          :shared-runs="runs"
          :can-view-job="canViewJob"
          @refresh="refreshWork()"
          :project-slug="slug"
          :ticket-ref="ref"
          :ticket-id="ticket.id"
          :ticket-links="ticketLinks"
          :can-work="canUnlinkFleetRun && ticketWritable"
          @changed="refetchAll()"
        />
        <TicketMocks :slug="slug" :ticket-id="ticket.id" />
        <!-- R3-19: below lg the rail comes last; this jumps to its Next step actions. -->
        <a href="#ticket-next-step" class="inline-flex text-sm text-link underline-offset-4 hover:underline lg:hidden">{{ t('tickets.detail.jumpToActions') }}</a>
      </div>


      <div class="min-w-0 lg:col-span-2 lg:col-start-1 lg:row-start-2">
        <TicketActivity
          :ticket="ticket"
          :project-slug="slug"
          :ticket-ref="ref"
          :editing="editState.isEditing"
          :edit-description="editState.description"
          :read-only-description="deletedDraft?.description ?? null"
          :can-comment="canComment && ticketWritable"
          :read-only="!ticketWritable"
          :history="ticketHistory"
          :links="ticketLinks"
          @update:edit-description="editState.description = $event"
        />
      </div>

      <!-- R3-19: the rail follows the description and activity in reading and tab order; grid placement keeps it on the right. -->
      <div class="min-w-0 space-y-3 lg:col-span-1 lg:col-start-3 lg:row-start-1 lg:row-span-2 lg:sticky lg:top-[72px] lg:self-start">
        <TicketWatchButton v-if="ticketWritable" :project-slug="slug" :ticket-ref="ref" />
        <TicketProperties
          :has-work-action="!!nextStep && !editState.isEditing"
          :read-only="!ticketWritable"
          :ticket="ticket"
          :project-slug="slug"
          :ticket-ref="ref"
          :ticket-links="ticketLinks"
          :all-labels="allLabels"
          :can-assign="canAssign"
          :can-label="canLabel"
          :can-unlabel="canUnlabel"
          :can-link="canLink"
          :can-delete="canDelete"
          @transition="onTransition"
          @changed="refetchAll()"
        />
      </div>
    </div>
  </div>
</template>
