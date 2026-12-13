<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useNotifications } from '~/composables/useNotifications'
import { useUserEvents } from '~/composables/useUserEvents'
import { createDebouncer } from '~/lib/debounce'
import { isInAppPath, notificationDetail, notificationText } from '~/lib/notifications'
import { useLocalDates } from '~/lib/local-dates'
import type { NotificationDto, NotificationPage } from '~/lib/notification-types'

definePageMeta({ layout: 'default' })

/** Fleet S4a §5: the full inbox, newest first, with an unread filter. */
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const { list, markRead, markAllRead, unreadCount, refresh } = useNotifications()

const unreadOnly = ref(false)
const data = ref<NotificationPage | null>(null)
const failed = ref(false)

const writing = ref(false)
let latestLoad = 0
let currentPage = 1

async function load(current = 1): Promise<void> {
  const request = ++latestLoad
  if (current !== currentPage) data.value = null
  currentPage = current
  failed.value = false
  try {
    const result = await list({ current, unreadOnly: unreadOnly.value })
    if (request !== latestLoad) return
    if (!result.records.length && current > 1) return load(1)
    data.value = result
    // A new item may reach this page before the header observes its live event.
    if (unreadOnly.value ? result.total !== unreadCount.value : !unreadCount.value && result.records.some(row => !row.readAt)) {
      void refresh().catch(() => undefined)
    }
  } catch {
    if (request === latestLoad) failed.value = true
  }
}

async function setFilter(value: boolean): Promise<void> {
  if (unreadOnly.value === value) return
  unreadOnly.value = value
  data.value = null
  await load(1)
}

async function read(item?: NotificationDto): Promise<void> {
  if (writing.value) return
  writing.value = true
  try {
    if (item) await markRead(item.id)
    else await markAllRead()
    await load(currentPage)
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    writing.value = false
  }
}

async function open(item: NotificationDto): Promise<void> {
  if (!isInAppPath(item.link)) {
    if (!item.readAt) await read(item)
    return
  }
  if (!item.readAt) {
    try {
      await markRead(item.id)
    } catch {
      // Navigation still happens.
    }
  }
  await navigateTo(item.link)
}

const liveReload = createDebouncer(() => { void load(currentPage) }, 300)
useUserEvents(() => liveReload.trigger())
onMounted(() => { void load(1) })
onBeforeUnmount(() => {
  latestLoad++
  liveReload.cancel()
})
</script>

<template>
  <div class="space-y-6">
    <InboxHeader section="notifications" />

    <div class="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        :variant="unreadOnly ? 'outline' : 'default'"
        :aria-pressed="unreadOnly ? 'false' : 'true'"
        data-testid="notifications-filter-all"
        @click="setFilter(false)"
      >
        {{ t('notifications.filter.all') }}
      </Button>
      <Button
        size="sm"
        :variant="unreadOnly ? 'default' : 'outline'"
        :aria-pressed="unreadOnly ? 'true' : 'false'"
        data-testid="notifications-filter-unread"
        @click="setFilter(true)"
      >
        {{ t('notifications.filter.unread') }}
      </Button>
      <Button class="ml-auto" variant="ghost" size="sm" :disabled="writing || unreadCount === 0" data-testid="notifications-mark-all" @click="read()">
        {{ t('notifications.markAllRead') }}
      </Button>
    </div>

    <div v-if="failed && data" class="flex items-center gap-3 text-sm" role="status">
      {{ t('inbox.stale') }}
      <button type="button" class="text-link" @click="load(currentPage)">{{ t('common.retry') }}</button>
    </div>
    <ErrorState v-if="failed && !data" @retry="load(currentPage)" />
    <LoadingState v-else-if="!data" />
    <p v-else-if="data.records.length === 0" class="text-sm text-muted-foreground" data-testid="notifications-empty">
      {{ unreadOnly ? t('notifications.emptyUnread') : t('notifications.empty') }}
    </p>
    <ul v-else class="divide-y divide-border rounded-lg border bg-card">
      <li v-for="item in data.records" :key="item.id" class="flex flex-wrap items-center gap-x-3 px-3 py-2 hover:bg-muted/50">
        <button
          type="button"
          class="flex min-w-0 flex-1 basis-56 items-start gap-3 py-1 text-left"
          :class="item.readAt ? 'text-muted-foreground' : 'text-foreground'"
          data-testid="notifications-row"
          :data-id="item.id"
          @click="open(item)"
        >
          <span class="mt-2 h-2 w-2 shrink-0 rounded-full" :class="item.readAt ? 'bg-transparent' : 'bg-primary'" aria-hidden="true" />
          <span class="min-w-0 flex-1">
            <span class="mb-1 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
              <span>{{ t(`notifications.categories.${item.category}.label`) }}</span>
              <time :datetime="item.createdAt">{{ dates.dateTime(item.createdAt) }}</time>
              <span v-if="!item.readAt" class="font-medium text-link">{{ t('notifications.filter.unread') }}</span>
            </span>
            <span class="block break-words text-sm" :class="item.readAt ? '' : 'font-medium'">{{ notificationText(item, i18n) }}</span>
            <span v-if="item.resolvedAt" class="mt-1 inline-block rounded border border-border px-1.5 py-0.5 text-xs font-normal text-muted-foreground" data-testid="notification-resolved">{{ t('notifications.resolved') }}</span>
            <span v-if="notificationDetail(item, i18n)" class="mt-1 line-clamp-2 break-words text-xs text-muted-foreground">{{ notificationDetail(item, i18n) }}</span>
          </span>
        </button>
        <button
          v-if="!item.readAt"
          type="button"
          :disabled="writing"
          class="ml-auto min-h-10 px-2 text-xs font-medium text-link hover:underline disabled:opacity-50"
          data-testid="notification-read"
          @click="read(item)"
        >{{ t('inbox.markRead') }}</button>
      </li>
    </ul>

    <div v-if="data && (data.hasNext || data.current > 1)" class="flex items-center justify-end gap-2">
      <span class="mr-auto text-sm text-muted-foreground">{{ t('inbox.page', { page: data.current }) }}</span>
      <Button variant="outline" size="sm" :disabled="data.current <= 1" data-testid="notifications-prev" @click="load(data.current - 1)">
        {{ t('notifications.prev') }}
      </Button>
      <Button variant="outline" size="sm" :disabled="!data.hasNext" data-testid="notifications-next" @click="load(data.current + 1)">
        {{ t('notifications.next') }}
      </Button>
    </div>
  </div>
</template>
