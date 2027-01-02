<script setup lang="ts">
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { needsYou, type TicketWork } from '~/lib/ticket-board'
import { activeBoardFilters, boardFilterOptions, filterBoardTickets, UNASSIGNED } from '~/lib/board-filters'
import { focusById } from '~/lib/focus-target'
import { nextTick } from 'vue'
import { FILTER_CONTROL_CLASS } from '~/lib/form-control'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { useTicketBoardPages, type TicketPage } from '~/composables/useTicketBoardPages'
import { createDebouncer } from '~/lib/debounce'
import { useProjectRef } from '~/composables/useProjectRef'
import ProjectSetupChecklist from '~/components/ProjectSetupChecklist.vue'

definePageMeta({ layout: 'default' })

interface Assignee {
  kind: 'user' | 'agent'
  id: string
  name: string
}

interface Ticket {
  id: string
  ref: string
  title: string
  type: 'BUG' | 'ENHANCEMENT'
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
  status: 'CREATED' | 'VERIFIED' | 'IN_PROGRESS' | 'VERIFY_FIX' | 'CLOSED' | 'REJECTED'
  assignee?: Assignee | null
  labels?: Array<{ id: string; name: string }>
  updatedAt?: string
  work?: TicketWork | null
  allowedActions?: string[]
}

const route = useRoute()
const router = useRouter()
const { t } = useI18n()

const slug = route.params.project as string
const projectRef = useProjectRef(slug)
void projectRef.load().catch(() => undefined)
const boardTitle = computed(() => projectRef.name.value || slug)

const { $api } = useApi()
const toast = useAppToast()

// The legacy import endpoint is available only while the project still has a legacy VCS record.
const { data: legacyVcsConnection } = useAsyncData(
  `vcs-legacy-${slug}`,
  async () => {
    try {
      return await $api.get(apiPath`/projects/${slug}/vcs`)
    } catch {
      return null
    }
  },
)
const hasLegacyVcsConnection = computed(() => legacyVcsConnection.value != null)

const BOARD_PAGE_SIZE = 100

const { data: ticketsData, pending, error, refresh } = useAsyncData(
  `tickets-${slug}`,
  () => $api.get<TicketPage<Ticket>>(apiPath`/projects/${slug}/tickets`, { query: { size: BOARD_PAGE_SIZE, order: 'open_first', include: 'work' } }),
)

const { tickets, hasNext, loadingMore, loadMoreTickets, reloadLoaded } = useTicketBoardPages(
  ticketsData,
  current => $api.get<TicketPage<Ticket>>(apiPath`/projects/${slug}/tickets`, {
    query: { current, size: BOARD_PAGE_SIZE, order: 'open_first', include: 'work' },
  }),
  err => toast.error(extractApiError(err)),
)

// Track 1 Slice 5: live updates. Comments do not change the board.
const LIVE_RELOAD_DEBOUNCE_MS = 300
const liveReload = createDebouncer(() => { void reloadLoaded() }, LIVE_RELOAD_DEBOUNCE_MS)
onBeforeUnmount(() => liveReload.cancel())

// A flow changes its state without a live event, so a board that only listened would miss a question.
const BOARD_POLL_MS = 30_000
const polling = useVisiblePolling(async () => { await reloadLoaded() }, BOARD_POLL_MS)
onMounted(() => polling.start())
onBeforeUnmount(() => polling.stop())

useProjectEvents(slug, {
  onEvent: (event) => {
    if (event.action !== 'commented') liveReload.trigger()
  },
  // A job that starts or ends changes what a card says, and sends no ticket event.
  onFleetJob: () => liveReload.trigger(),
  onResync: () => liveReload.trigger(),
})

const search = ref('')
const priorityFilter = ref<Ticket['priority'] | null>(null)
const PRIORITIES: Ticket['priority'][] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']

// R3-14: assignee, type and label filters beside search and priority, all over the loaded tickets.
const assigneeFilter = ref('')
const typeFilter = ref('')
const labelFilter = ref('')
const filterOptions = computed(() => boardFilterOptions(tickets.value))
watch(filterOptions, (options) => {
  const next = activeBoardFilters({ assigneeId: assigneeFilter.value, labelId: labelFilter.value, type: typeFilter.value }, options)
  assigneeFilter.value = next.assigneeId
  labelFilter.value = next.labelId
  typeFilter.value = next.type
})
/** The tickets that wait for a person. The count ignores the other filters, so it always tells the whole story. */
const onlyNeedsYou = ref(false)
const needsYouCount = computed(() => tickets.value.filter(needsYou).length)
const filteredTickets = computed(() => filterBoardTickets(onlyNeedsYou.value ? tickets.value.filter(needsYou) : tickets.value, {
  search: search.value,
  priority: priorityFilter.value,
  assigneeId: assigneeFilter.value || null,
  type: typeFilter.value || null,
  labelId: labelFilter.value || null,
}))
const isFiltering = computed(() => search.value.trim() !== '' || priorityFilter.value !== null
  || onlyNeedsYou.value || assigneeFilter.value !== '' || typeFilter.value !== '' || labelFilter.value !== '')
function clearFilters() {
  onlyNeedsYou.value = false
  search.value = ''
  priorityFilter.value = null
  assigneeFilter.value = ''
  typeFilter.value = ''
  labelFilter.value = ''
  // US-004: the Clear filters control is removed by its own click, so the search field takes focus.
  void nextTick(() => { focusById('board-search') })
}

const showCreateDialog = ref(false)
const showImportDialog = ref(false)

function handleOpenTicket(ticket: Ticket) {
  router.push(`/${slug}/tickets/${ticket.ref}`)
}

function handleCreated() {
  showCreateDialog.value = false
  // US-010 (03-03): the ticket board refreshes through the pages it already loaded, so a creation
  // neither collapses the board back to page 1 nor drops the later pages' matches. The silent
  // reload swaps them in together, exactly as a live update does.
  void reloadLoaded()
}
</script>

<template>
  <div class="space-y-6">
    <ProjectSetupChecklist :slug="slug" />
    <PageHeader :title="boardTitle">
      <template #actions>
        <Button @click="showCreateDialog = true">
          {{ t('tickets.newTicket') }}
        </Button>
        <Button v-if="hasLegacyVcsConnection" variant="outline" @click="showImportDialog = true">
          {{ t('vcs.importIssue.button') }}
        </Button>
      </template>
    </PageHeader>

    <LoadingState v-if="pending" />
    <ErrorState v-else-if="error" @retry="refresh()" />
    <template v-else>
      <div class="flex flex-wrap items-center gap-2" role="search">
        <label class="sr-only" for="board-search">{{ t('tickets.filter.search') }}</label>
        <input
          id="board-search"
          v-model="search"
          type="search"
          :placeholder="t('tickets.filter.search')"
          class="h-9 w-full rounded-md border border-input bg-card px-3 text-sm placeholder:text-muted-foreground sm:w-64"
        >
        <Button type="button" :variant="onlyNeedsYou ? 'default' : 'outline'" class="h-11 sm:h-9" :aria-pressed="onlyNeedsYou" data-testid="board-needs-you" @click="onlyNeedsYou = !onlyNeedsYou">
          {{ t('tickets.filter.needsYou', { n: needsYouCount }) }}
        </Button>
        <div class="flex flex-wrap gap-1" role="group" :aria-label="t('tickets.filter.priority')">
          <button
            v-for="p in PRIORITIES"
            :key="p"
            type="button"
            :aria-pressed="priorityFilter === p"
            :class="[
              'h-11 sm:h-9 cursor-pointer rounded-md border px-3 text-xs font-medium transition-colors',
              priorityFilter === p ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-card text-muted-foreground hover:text-foreground',
            ]"
            @click="priorityFilter = priorityFilter === p ? null : p"
          >
            {{ t(`tickets.priority.${p}`) }}
          </button>
        </div>
        <label class="sr-only" for="board-filter-assignee">{{ t('tickets.filter.assignee') }}</label>
        <select
          id="board-filter-assignee"
          v-model="assigneeFilter"
          :class="`${FILTER_CONTROL_CLASS} min-w-0 max-w-full`"
          :title="filterOptions.assignees.find(person => person.id === assigneeFilter)?.name"
        >
          <option value="">{{ t('tickets.filter.assignee') }}: {{ t('tickets.filter.any') }}</option>
          <option :value="UNASSIGNED">{{ t('tickets.filter.unassigned') }}</option>
          <option v-for="person in filterOptions.assignees" :key="person.id" :value="person.id">{{ person.name }}</option>
        </select>
        <label class="sr-only" for="board-filter-type">{{ t('tickets.filter.type') }}</label>
        <select id="board-filter-type" v-model="typeFilter" :class="FILTER_CONTROL_CLASS">
          <option value="">{{ t('tickets.filter.type') }}: {{ t('tickets.filter.any') }}</option>
          <option v-for="type in filterOptions.types" :key="type" :value="type">{{ t(`tickets.type.${type}`) }}</option>
        </select>
        <label v-if="filterOptions.labels.length > 0" class="sr-only" for="board-filter-label">{{ t('tickets.filter.label') }}</label>
        <select v-if="filterOptions.labels.length > 0" id="board-filter-label" v-model="labelFilter" :class="FILTER_CONTROL_CLASS">
          <option value="">{{ t('tickets.filter.label') }}: {{ t('tickets.filter.any') }}</option>
          <option v-for="label in filterOptions.labels" :key="label.id" :value="label.id">{{ label.name }}</option>
        </select>
        <Button v-if="isFiltering" variant="ghost" size="sm" @click="clearFilters">{{ t('tickets.filter.clear') }}</Button>
        <p v-if="isFiltering" class="text-xs text-muted-foreground" aria-live="polite">
          {{ t('tickets.filter.showing', { n: filteredTickets.length, total: tickets.length }) }}
        </p>
      </div>
    <p v-if="isFiltering && !filteredTickets.length" class="py-8 text-center text-sm text-muted-foreground">
      {{ t('tickets.filter.noMatches') }}
    </p>
    <TicketBoard
      v-else
      :filtering="isFiltering"
      :tickets="filteredTickets"
      :project-slug="slug"
      @open-ticket="handleOpenTicket"
      @changed="reloadLoaded()"
    />
    </template>
    <div v-if="hasNext" class="flex flex-col items-center gap-2">
      <p class="text-center text-xs text-muted-foreground" data-testid="board-partial">{{ t('tickets.board.partial', { n: tickets.length, total: ticketsData?.total ?? tickets.length }) }}</p>
      <Button variant="outline" :disabled="loadingMore" @click="loadMoreTickets">
        {{ loadingMore ? t('common.loading') : t('tickets.loadMore') }}
      </Button>
    </div>

    <CreateTicketDialog
      :open="showCreateDialog"
      :project-slug="slug"
      @update:open="showCreateDialog = $event"
      @created="handleCreated"
    />

    <ImportIssueDialog
      v-if="hasLegacyVcsConnection"
      :open="showImportDialog"
      :project-slug="slug"
      @update:open="showImportDialog = $event"
    />
  </div>
</template>
