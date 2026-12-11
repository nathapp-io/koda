<script setup lang="ts">
import { MessagesSquare } from 'lucide-vue-next'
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

async function loadPage(status: ThreadListStatus = threadsList.status.value, filter = filterValue(), withMembers = false): Promise<boolean> {
  const mine = ++pageLoad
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

async function selectStatus(status: ThreadListStatus): Promise<void> {
  const filter = filterValue()
  if (await loadPage(status, filter, true)) {
    await router?.replace({ query: urlQuery(status, filter) })
  }
}

async function applyFilters(): Promise<void> {
  const filter = filterValue()
  void router?.replace({ query: urlQuery(threadsList.status.value, filter) })
  await loadPage(threadsList.status.value, filter)
}
function onSearch(event: Event): void {
  search.value = (event.target as HTMLInputElement).value
  if (debounce) clearTimeout(debounce)
  debounce = setTimeout(() => { void applyFilters() }, 300)
}
function toggleMine(): void {
  mineOnly.value = !mineOnly.value
  if (debounce) clearTimeout(debounce)
  debounce = undefined
  void applyFilters()
}
function clearFilters(): void {
  search.value = ''
  mineOnly.value = false
  if (debounce) clearTimeout(debounce)
  debounce = undefined
  void applyFilters()
}

onMounted(() => {
  // R3-23: the URL decides the first tab; member names load once, with the first read.
  void loadPage(threadStatusFromQuery(route.query?.status), filterValue(), true)
})
onUnmounted(() => {
  if (debounce) clearTimeout(debounce)
})
</script>

<template>
  <div class="space-y-5">
    <PageHeader :title="t('fleet.threads.list.title')">
      <template #icon><MessagesSquare class="h-5 w-5" aria-hidden="true" /></template>
      <template #actions>
        <NuxtLink v-if="canCreate" :to="`/${slug}/threads/new`" class="inline-flex items-center rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">
          {{ t('fleet.threads.list.newThread') }}
        </NuxtLink>
      </template>
    </PageHeader>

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

    <div class="flex flex-wrap items-center gap-3">
      <input type="search" data-testid="thread-list-search" :value="search" :class="FILTER_CONTROL_CLASS" :placeholder="t('fleet.threads.list.search')" @input="onSearch">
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
