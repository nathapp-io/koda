<script setup lang="ts">
import type { TicketHistoryEntry } from '~/lib/ticket-feed'
import { computed, reactive, ref as vueRef, onMounted, onBeforeUnmount, watch } from 'vue'
import TicketHeader from '~/components/TicketHeader.vue'
import TicketActivity from '~/components/TicketActivity.vue'
import TicketProperties from '~/components/TicketProperties.vue'
import TicketFleetRuns from '~/components/TicketFleetRuns.vue'
import TicketWatchButton from '~/components/TicketWatchButton.vue'
import { isLinkableTicket, ticketDispatchQuery } from '~/lib/fleet-ticket-links'
import { ticketFixHref, ticketNextStepHref } from '~/lib/ticket-next-step'
import { useTicketNextStep } from '~/composables/useTicketNextStep'
import { createDebouncer } from '~/lib/debounce'
import { apiPath } from '~/lib/api-path'
import { isNotFoundError } from '~/lib/not-found'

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
  allowedActions?: Array<'verify' | 'start' | 'fix' | 'verify-fix' | 'reject' | 'close'>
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

const { data: ticketLinksData } = useAsyncData(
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

async function reloadLinksSilently() {
  try {
    ticketLinksData.value = await ($api.get(apiPath`/projects/${slug}/tickets/${ref}/links`) as Promise<TicketLink[]>)
  }
  catch {
    // The next live event or a resync retries.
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

const editState = reactive({
  isEditing: false,
  title: '',
  description: '',
  priority: 'MEDIUM' as 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW',
  type: 'BUG' as Ticket['type'],
})

function startEdit() {
  if (!ticket.value) return
  editState.title = ticket.value.title
  editState.description = ticket.value.description ?? ''
  editState.priority = ticket.value.priority
  editState.type = ticket.value.type
  editState.isEditing = true
}

function cancelEdit() {
  editState.isEditing = false
}

async function saveEdit() {
  if (!ticket.value) return
  try {
    await $api.patch(apiPath`/projects/${slug}/tickets/${ref}`, {
      title: editState.title,
      description: editState.description,
      priority: editState.priority,
      type: editState.type,
    })
    await refresh()
    editState.isEditing = false
    toast.success(t('tickets.toast.updated'))
  } catch {
    toast.error(t('tickets.toast.updateFailed'))
  }
}

// Controls follow the caller's permission keys in THIS project (the API decides; this only avoids
// offering actions that would 403). `useProjectPermissions` is SSR-friendly, so the gates are
// populated before hydration — no flash of "no controls" → "controls appear" on first paint — and a
// pending or failed fetch leaves every key absent, which hides the control (fail closed).
const { permissions, pending: permissionsPending } = useProjectPermissions(slug)
const { step: ticketStep, load: loadTicketStep } = useTicketNextStep(slug, ref)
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
  return { path: `/${slug}/fleet/dispatch`, query: ticketDispatchQuery(current) }
})

const nextStep = computed(() => {
  const current = ticket.value
  const step = ticketStep.value
  if (!current || !step || !isLinkableTicket(current.status)) return null

  const allowed = step.kind === 'writeSpec'
    ? canCreateThread.value
    : step.kind === 'openThread' || (step.kind === 'implement' && step.threadId !== null)
      ? permissions.value.has('thread.read')
      : canDispatch.value && hasFleetRepo.value
  if (!allowed) return null

  return {
    labelKey: `fleet.tickets.next.${step.kind}`,
    href: ticketNextStepHref(step, slug, current.ref),
    ...(step.kind === 'review' ? { fixHref: ticketFixHref(step, slug) } : {}),
  }
})

onMounted(() => {
  watch([ticketLinks, canReadRuns, canReadThreads, permissionsPending], () => {
    if (!permissionsPending.value) void loadTicketStep(ticketLinks.value, { runs: canReadRuns.value, threads: canReadThreads.value })
  }, { immediate: true })
})

async function refetchAll() {
  // Silent reloads: refresh() would flip `pending` and swap the page for
  // LoadingState, unmounting the properties rail mid-interaction.
  // R3-16: the caller's own transition or assignment shows in the feed even if the live stream lags.
  await Promise.all([reloadTicketSilently(), reloadLinksSilently(), reloadLabelsSilently(), reloadHistorySilently()])
  await loadTicketStep(ticketLinks.value, { runs: canReadRuns.value, threads: canReadThreads.value })
}

async function onTransition() {
  toast.success(t('tickets.toast.updated'))
  await refetchAll()
}

function onPageKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && editState.isEditing) {
    cancelEdit()
    return
  }
  const target = event.target as HTMLElement | null
  if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return
  if ((event.key === 'e' || event.key === 'E') && !editState.isEditing && ticket.value) {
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
          {{ t('tickets.live.deleted') }}
        </div>
        <TicketHeader
          :ticket="ticket"
          :editing="editState.isEditing"
          :edit-title="editState.title"
          :edit-priority="editState.priority"
          :edit-type="editState.type"
          :dispatch-href="dispatchHref"
          :next-step="nextStep"
          @start-edit="startEdit"
          @cancel-edit="cancelEdit"
          @save="saveEdit"
          @update:edit-title="editState.title = $event"
          @update:edit-priority="editState.priority = $event"
          @update:edit-type="editState.type = $event"
        />
        <TicketFleetRuns
          :project-slug="slug"
          :ticket-ref="ref"
          :ticket-id="ticket.id"
          :ticket-links="ticketLinks"
          :can-work="canUnlinkFleetRun"
          @changed="refetchAll()"
        />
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
          :history="ticketHistory"
          :links="ticketLinks"
          @update:edit-description="editState.description = $event"
        />
      </div>

      <!-- R3-19: the rail follows the description and activity in reading and tab order; grid placement keeps it on the right. -->
      <div class="min-w-0 space-y-3 lg:col-span-1 lg:col-start-3 lg:row-start-1 lg:row-span-2 lg:sticky lg:top-[72px] lg:self-start">
        <TicketWatchButton :project-slug="slug" :ticket-ref="ref" />
        <TicketProperties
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
