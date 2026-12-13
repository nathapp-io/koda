<script setup lang="ts">
import { THREAD_LIST_TABS, threadStatusFromQuery, threadStatusQuery } from '~/lib/thread-list'
import { FILTER_CONTROL_CLASS } from '~/lib/form-control'
import type { ThreadListStatus } from '~/lib/thread-list'
import type { LocationQueryRaw } from 'vue-router'

const route = useRoute()
const initialQuery = route.query ?? {}
const search = ref(typeof initialQuery.q === 'string' ? initialQuery.q : '')
const mineOnly = ref(initialQuery.mine === '1' || initialQuery.mine === 'true')
let debounce: ReturnType<typeof setTimeout> | undefined
const hasFilters = computed(() => Boolean(search.value.trim()) || mineOnly.value)
function filterValue(): { q?: string; mine?: boolean } {
  return { ...(search.value.trim() ? { q: search.value.trim() } : {}), ...(mineOnly.value ? { mine: true } : {}) }
}
const router = typeof useRouter === 'function' ? useRouter() : null
const slug = route.params.project as string
const { t } = useI18n()
const threadsList = useThreads(slug)

/**
 * The status the page is asking for. `threadsList.status` only moves once a read applies, so while a
 * tab read is in flight that ref still names the tab being left: a filter change must take its status
 * from here, or it would ask for the old tab and its newer generation would discard the clicked one.
 */
const requestedStatus = ref<ThreadListStatus>(threadStatusFromQuery(initialQuery.status))
const members = useProjectMemberNames(slug)
// Permissions P1 US-007: creating a thread needs `thread.create` in this project (still plus the
// project's threads feature flag). A pending or failed permissions fetch leaves the key absent.
const { permissions } = useProjectPermissions(slug)
const canCreate = computed(() => permissions.value.has('thread.create') && threadsList.threadsEnabled.value)
const pending = ref(true)
const loadFailed = ref(false)
const loadMoreFailed = ref(false)
/** R3-23: Active, Closed and Archived, in the order they render. */
const tabs = THREAD_LIST_TABS

/**
 * Bumped by every `loadPage()`. Only the newest read may settle `pending` or `loadFailed`: an
 * overtaken one that answers, or fails, after it must not hide the spinner or the list it shows
 * (koda#294, mirroring `pages/threads/index.vue`).
 */
let pageLoad = 0

async function loadPage(status: ThreadListStatus = requestedStatus.value, filter = filterValue(), withMembers = false): Promise<boolean> {
  const mine = ++pageLoad
  requestedStatus.value = status
  pending.value = true
  loadFailed.value = false
  loadMoreFailed.value = false
  try {
    // false when a newer selection overtook the thread read: its status is not the one on screen.
    const applied = await (Object.keys(filter).length ? threadsList.load(status, filter) : threadsList.load(status))
    if (withMembers) await members.load()
    // The members read answers on its own schedule, so `applied` alone is not enough: an Archived
    // read that applied before Active was clicked only releases here when its members request
    // answers — possibly after Active ran to completion. The page token makes that write nothing.
    return mine === pageLoad && applied
  } catch {
    if (mine === pageLoad) loadFailed.value = true
    return false
  } finally {
    if (mine === pageLoad) pending.value = false
  }
}

async function loadMore(): Promise<void> {
  loadMoreFailed.value = false
  try {
    await threadsList.loadMore()
  } catch {
    loadMoreFailed.value = true
  }
}

function urlQuery(status: ThreadListStatus, filter = filterValue()): LocationQueryRaw {
  const { q: _q, mine: _mine, ...rest } = route.query ?? {}
  return { ...rest, status: threadStatusQuery(status), ...(filter.q ? { q: filter.q } : {}), ...(filter.mine ? { mine: '1' } : {}) }
}

/** A search that has not fired yet belongs to the status being left: drop it. */
function cancelPendingSearch(): void {
  if (debounce) clearTimeout(debounce)
  debounce = undefined
}

async function selectStatus(status: ThreadListStatus): Promise<void> {
  // The typed filter is kept (it travels with the tab), but the search must not fire as well: it
  // would load the status this tab is replacing, and its newer generation would discard the tab.
  cancelPendingSearch()
  const filter = filterValue()
  if (await loadPage(status, filter, true)) {
    await router?.replace({ query: urlQuery(status, filter) })
  }
}

async function applyFilters(): Promise<void> {
  const filter = filterValue()
  // The requested status, not the applied one: a filter change during an in-flight tab read keeps
  // the tab the user clicked (B1).
  const status = requestedStatus.value
  void router?.replace({ query: urlQuery(status, filter) })
  await loadPage(status, filter)
}
function onSearch(event: Event): void {
  search.value = (event.target as HTMLInputElement).value
  cancelPendingSearch()
  debounce = setTimeout(() => { void applyFilters() }, 300)
}
function toggleMine(): void {
  mineOnly.value = !mineOnly.value
  cancelPendingSearch()
  void applyFilters()
}
function clearFilters(): void {
  search.value = ''
  mineOnly.value = false
  cancelPendingSearch()
  void applyFilters()
}

onMounted(() => {
  // R3-23: the URL decides the first tab; member names load once, with the first read.
  void loadPage(threadStatusFromQuery(route.query?.status), filterValue(), true)
})
onUnmounted(() => {
  cancelPendingSearch()
})
</script>

<template>
  <div class="mx-auto max-w-4xl space-y-5">
    <FleetThreadsThreadNavStatus v-if="!pending && !loadFailed" :enabled="threadsList.threadsEnabled.value" />
    <FleetThreadsThreadStart v-if="canCreate" :key="slug" :project="slug" />
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-lg font-semibold tracking-tight">{{ t('fleet.threads.list.title') }}</h2>
      <NuxtLink v-if="canCreate" :to="`/${slug}/threads/new`" class="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted">
        {{ t('fleet.threads.list.newThread') }}
      </NuxtLink>
    </div>

    <div class="flex flex-wrap items-center gap-3">
      <div class="inline-flex rounded-md border border-border p-1" role="group" :aria-label="t('fleet.threads.list.status')">
        <button
          v-for="tab in tabs"
          :key="tab.status"
          type="button"
          class="rounded px-3 py-1.5 text-sm"
          :class="threadsList.status.value === tab.status ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:text-foreground'"
          :aria-pressed="threadsList.status.value === tab.status"
          @click="selectStatus(tab.status)"
        >{{ t(tab.labelKey) }}</button>
      </div>
      <input type="search" maxlength="100" data-testid="thread-list-search" :value="search" :class="FILTER_CONTROL_CLASS" :placeholder="t('fleet.threads.list.search')" @input="onSearch">
      <Button type="button" data-testid="thread-list-mine" :aria-pressed="mineOnly" variant="outline" @click="toggleMine">{{ t('fleet.threads.list.mine') }}</Button>
    </div>

    <LoadingState v-if="pending" />
    <ErrorState v-else-if="loadFailed" @retry="loadPage()" />
    <template v-else>
      <div v-if="hasFilters && threadsList.threads.value.length === 0" class="rounded-md border border-border px-4 py-10 text-center text-sm text-muted-foreground">
        {{ t('fleet.threads.list.noMatch') }}
        <Button type="button" variant="outline" data-testid="thread-list-clear" @click="clearFilters">{{ t('fleet.threads.list.clearFilters') }}</Button>
      </div>
      <FleetThreadsThreadListTable v-else :threads="threadsList.threads.value" :status="threadsList.status.value" :name-of="members.nameOf" :slug="slug" />
      <div v-if="threadsList.hasNext.value || loadMoreFailed" class="flex flex-col items-center gap-2">
        <p v-if="loadMoreFailed" class="text-sm text-muted-foreground" role="alert">{{ t('fleet.threads.list.loadMoreFailed') }}</p>
        <Button v-if="threadsList.hasNext.value" variant="outline" data-testid="threads-load-more" :disabled="threadsList.loadingMore.value" @click="loadMore">
          {{ t('fleet.threads.list.loadMore') }}
        </Button>
      </div>
    </template>
  </div>
</template>
