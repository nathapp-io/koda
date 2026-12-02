<script setup lang="ts">
import { MessagesSquare } from 'lucide-vue-next'
import { THREAD_LIST_TABS, threadStatusFromQuery, threadStatusQuery } from '~/lib/thread-list'
import type { ThreadListStatus } from '~/lib/thread-list'

definePageMeta({ layout: 'default' })

/**
 * The personal thread list (fleet S5b 1d, S5b-R12). It mirrors `pages/[project]/threads/index.vue`
 * over the top-level `/threads` route: every row is the signed-in user's own WORKSPACE thread, so
 * the page needs no project slug and no membership question — only the kill switch the API reports.
 * R3-23: the same Active, Closed and Archived tabs, read from `lib/thread-list.ts` so both lists agree.
 */
const route = useRoute()
const router = typeof useRouter === 'function' ? useRouter() : null
const { t } = useI18n()
const auth = useAuth()
const threadsList = useWorkspaceThreads()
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

async function loadPage(status: ThreadListStatus = threadsList.status.value): Promise<boolean> {
  const mine = ++pageLoad
  pending.value = true
  loadFailed.value = false
  loadMoreFailed.value = false
  try {
    // false when a newer selection overtook this read: its status is not the one on screen.
    return await threadsList.load(status)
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
  if (await loadPage(status)) {
    // Active is the default tab, so its URL carries no `status` (lib/thread-list.ts).
    await router?.replace({ query: { ...(route.query ?? {}), status: threadStatusQuery(status) } })
  }
}

onMounted(() => {
  // R3-23: the URL decides the first tab, so a link to ?status=CLOSED opens the Closed list.
  void loadPage(threadStatusFromQuery(route.query?.status))
})
</script>

<template>
  <div class="space-y-5">
    <PageHeader :title="t('fleet.threads.workspace.title')">
      <template #icon><MessagesSquare class="h-5 w-5" aria-hidden="true" /></template>
      <template #actions>
        <NuxtLink v-if="threadsList.threadsEnabled.value" to="/threads/new" class="inline-flex items-center rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">
          {{ t('fleet.threads.list.newThread') }}
        </NuxtLink>
      </template>
    </PageHeader>

    <p v-if="!threadsList.threadsEnabled.value" class="text-sm text-muted-foreground">{{ t('fleet.threads.workspace.disabled') }}</p>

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
