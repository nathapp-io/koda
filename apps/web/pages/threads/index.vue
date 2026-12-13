<script setup lang="ts">
import { onUnmounted } from 'vue'
import type { UnifiedThreadScope } from '~/composables/useUnifiedThreads'
import { THREAD_LIST_TABS, threadStatusFromQuery, threadStatusQuery } from '~/lib/thread-list'
import type { ThreadListStatus } from '~/lib/thread-list'

definePageMeta({ layout: 'default' })

const route = useRoute()
const router = typeof useRouter === 'function' ? useRouter() : null
const { t } = useI18n()
const auth = useAuth()
const threadsList = useUnifiedThreads()
const scopes = ['all', 'personal', 'projects'] as const
const initialScope = route.query?.scope
const scope = ref<UnifiedThreadScope>(initialScope === 'personal' || initialScope === 'projects' ? initialScope : 'all')
const search = ref(typeof route.query?.q === 'string' ? route.query.q : '')
const requested = ref(threadStatusFromQuery(route.query?.status))
let timer: ReturnType<typeof setTimeout> | undefined
function onSearch(event: Event) {
  search.value = (event.target as HTMLInputElement).value
  clearTimeout(timer)
  timer = setTimeout(() => { void selectStatus(requested.value) }, 250)
}
onUnmounted(() => clearTimeout(timer))
function selectScope(next: UnifiedThreadScope) {
  scope.value = next
  void selectStatus(requested.value)
}
const pending = ref(true)
const loadFailed = ref(false)
const loadMoreFailed = ref(false)
const tabs = THREAD_LIST_TABS

/** Every row of this list is the caller's own thread, so the creator column answers their name. */
const nameOf = (userId: string): string => auth.user.value?.name ?? auth.user.value?.email ?? userId

/**
 * Bumped by every `loadPage()`. Only the newest read may settle `pending` or `loadFailed`: an
 * overtaken one that answers, or fails, after it must not hide the spinner or the list it shows.
 */
let pageLoad = 0

async function loadPage(status: ThreadListStatus = requested.value): Promise<boolean> {
  requested.value = status
  const mine = ++pageLoad
  pending.value = true
  loadFailed.value = false
  loadMoreFailed.value = false
  try {
    // false when a newer selection overtook this read: its status is not the one on screen.
    return await threadsList.load(status, { scope: scope.value, q: search.value.trim() })
  } catch {
    if (mine === pageLoad) loadFailed.value = true
    return false
  } finally {
    if (mine === pageLoad) pending.value = false
  }
}

/**
 * The next page of the same list (B2): the API pages `/threads`, so a user with more threads than
 * one page holds reaches the older ones here. A failure keeps the rows already loaded and reports
 * itself; the button stays, so the read can be retried.
 */
async function loadMore(): Promise<void> {
  loadMoreFailed.value = false
  try {
    await threadsList.loadMore()
  } catch {
    loadMoreFailed.value = true
  }
}

async function selectStatus(status: ThreadListStatus): Promise<void> {
  clearTimeout(timer)
  if (await loadPage(status)) {
    // Active is the default tab, so its URL carries no `status` (lib/thread-list.ts).
    await router?.replace({ query: { ...(route.query ?? {}), status: threadStatusQuery(status), scope: scope.value === 'all' ? undefined : scope.value, q: search.value.trim() || undefined } })
  }
}

onMounted(() => {
  // R3-23: the URL decides the first tab, so a link to ?status=CLOSED opens the Closed list.
  void loadPage(threadStatusFromQuery(route.query?.status))
})
</script>

<template>
  <div class="mx-auto max-w-4xl space-y-5">
    <FleetThreadsThreadNavStatus v-if="!pending && !loadFailed" :enabled="threadsList.threadsEnabled.value" />
    <FleetThreadsThreadStart v-if="threadsList.threadsEnabled.value" />
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-lg font-semibold tracking-tight">{{ t('fleet.threads.workspace.title') }}</h2>
      <NuxtLink v-if="threadsList.threadsEnabled.value" to="/threads/new" class="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted">
        {{ t('fleet.threads.list.newThread') }}
      </NuxtLink>
    </div>

    <p v-if="!threadsList.threadsEnabled.value" class="text-sm text-muted-foreground">{{ t('fleet.threads.workspace.disabled') }}</p>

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
      <div class="inline-flex rounded-lg bg-muted p-1" role="group" :aria-label="t('fleet.threads.start.audience')">
        <button v-for="item in scopes" :key="item" type="button" :aria-pressed="scope === item" :data-testid="'thread-filter-' + item"
          class="rounded-md px-3 py-2 text-sm" :class="scope === item ? 'bg-card shadow-sm' : 'text-muted-foreground'" @click="selectScope(item)">
          {{ t(`fleet.threads.start.${item}`) }}
        </button>
      </div>
      <input type="search" maxlength="100" data-testid="thread-list-search" :value="search" class="min-w-0 rounded-lg border bg-card px-3 py-2 text-sm" :aria-label="t('fleet.threads.list.search')" :placeholder="t('fleet.threads.list.search')" @input="onSearch">
    </div>

    <LoadingState v-if="pending" />
    <ErrorState v-else-if="loadFailed" @retry="loadPage()" />
    <template v-else>
      <FleetThreadsThreadListTable :threads="threadsList.threads.value" :status="threadsList.status.value" :name-of="nameOf" base-path="/threads" />
      <p v-if="threadsList.threads.value.length === 0" class="text-center text-sm text-muted-foreground" data-testid="workspace-threads-empty-hint">{{ t('fleet.threads.workspace.emptyHint') }}</p>
      <div v-if="threadsList.hasNext.value || loadMoreFailed" class="flex flex-col items-center gap-2">
        <p v-if="loadMoreFailed" class="text-sm text-muted-foreground" role="alert">{{ t('fleet.threads.list.loadMoreFailed') }}</p>
        <Button v-if="threadsList.hasNext.value" variant="outline" data-testid="threads-load-more" :disabled="threadsList.loadingMore.value" @click="loadMore">
          {{ t('fleet.threads.list.loadMore') }}
        </Button>
      </div>
    </template>
  </div>
</template>
