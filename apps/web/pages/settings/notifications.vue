<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useBrowserApprovalNotificationPreference } from '~/composables/useBrowserApprovalNotificationPreference'
import { useNotificationPreferences } from '~/composables/useNotificationPreferences'
import { NOTIFICATION_CATEGORIES } from '~/lib/notification-types'
import type { NotificationCategory } from '~/lib/notification-types'

definePageMeta({ layout: 'default' })

/** Notification preferences; missing category rows default to on for in-app and email. */
const { t } = useI18n()
const toast = useAppToast()
const { view, pending, load, setInApp, setEmail, setTelegram, setEmailEnabled } = useNotificationPreferences()
// US-004: the browser-approval preference is local to this browser and shared with the header's
// notices, so it is read outside the server-preference load below.
const browser = useBrowserApprovalNotificationPreference()

/**
 * US-012: a category the API did not list must not read as Telegram being on: the API decides the
 * default of a missing row, and the page only shows what it answered.
 */
function telegramOf(category: NotificationCategory): boolean {
  return view.value.items.find((i) => i.category === category)?.telegram ?? false
}

const rows = computed(() => NOTIFICATION_CATEGORIES.map((category) => {
  const item = view.value.items.find((i) => i.category === category)
  return { category, inApp: item?.inApp ?? true, email: item?.email ?? true, telegram: telegramOf(category) }
}))

/** True when the first load failed: never show defaulted (all-on) toggles the user could save over real settings. */
const loadFailed = ref(false)

async function reload(): Promise<void> {
  try {
    await load()
    loadFailed.value = false
  } catch (err: unknown) {
    loadFailed.value = view.value.items.length === 0
    toast.error(extractApiError(err))
  }
}

async function onToggle(category: NotificationCategory, event: Event): Promise<void> {
  const box = event.target as HTMLInputElement
  const checked = box.checked
  try {
    await setInApp(category, checked)
    toast.success(t('notifications.preferences.saved'))
  } catch (err: unknown) {
    box.checked = !checked
    toast.error(extractApiError(err))
  }
}

async function onEmailToggle(category: NotificationCategory, event: Event): Promise<void> {
  const box = event.target as HTMLInputElement
  const checked = box.checked
  try {
    await setEmail(category, checked)
    toast.success(t('notifications.preferences.saved'))
  } catch (err: unknown) {
    box.checked = !checked
    toast.error(extractApiError(err))
  }
}

async function onEmailEnabledToggle(event: Event): Promise<void> {
  const box = event.target as HTMLInputElement
  const checked = box.checked
  try {
    await setEmailEnabled(checked)
    toast.success(t('notifications.preferences.saved'))
  } catch (err: unknown) {
    box.checked = !checked
    toast.error(extractApiError(err))
  }
}

/**
 * operator-telegram US-012: the Telegram box of one category. A failed write puts the box back to
 * what the view still holds — the last answer the API gave — and says why.
 */
async function onTelegramToggle(category: NotificationCategory, event: Event): Promise<void> {
  const box = event.target as HTMLInputElement
  const checked = box.checked
  try {
    await setTelegram(category, checked)
    toast.success(t('notifications.preferences.saved'))
  } catch (err: unknown) {
    box.checked = telegramOf(category)
    toast.error(extractApiError(err))
  }
}

onMounted(() => { void reload() })

/** The box must end up showing the shared value: a refused permission leaves the preference off. */
async function onBrowserApprovalToggle(event: Event): Promise<void> {
  const box = event.target as HTMLInputElement
  await browser.toggle()
  box.checked = browser.enabled.value
}
</script>

<template>
  <div class="max-w-2xl space-y-6">
    <PageHeader :title="t('notifications.preferences.title')" :subtitle="t('notifications.preferences.subtitle')" />
    <LoadingState v-if="pending && view.items.length === 0" />
    <ErrorState v-else-if="loadFailed" @retry="reload()" />
    <div v-else class="space-y-4">
      <p v-if="!view.emailAvailable" class="text-sm text-muted-foreground">{{ t('notifications.preferences.emailUnavailable') }}</p>
      <label class="flex items-center justify-between gap-4 rounded-md border border-border px-4 py-3">
        <span class="text-sm font-medium">{{ t('notifications.preferences.emailEnabled') }}</span>
        <input
          id="notification-email-master"
          data-testid="notification-email-master"
          type="checkbox"
          class="h-5 w-5 accent-primary"
          :checked="view.emailEnabled"
          :disabled="!view.emailAvailable"
          @change="onEmailEnabledToggle($event)"
        >
      </label>
    <ul class="divide-y divide-border rounded-md border border-border">
      <!-- US-012: the three boxes wrap below the text on a narrow screen. -->
      <li v-for="row in rows" :key="row.category" class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
        <label :for="`notification-pref-${row.category}`" class="min-w-0 flex-1 basis-56">
          <span class="block text-sm font-medium">{{ t(`notifications.categories.${row.category}.label`) }}</span>
          <span class="block text-xs text-muted-foreground">{{ t(`notifications.categories.${row.category}.description`) }}</span>
        </label>
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
          <label :for="`notification-pref-${row.category}`" class="flex min-h-11 shrink-0 items-center gap-2 text-xs text-muted-foreground sm:min-h-0">
            {{ t('notifications.preferences.inApp') }}
            <input
              :id="`notification-pref-${row.category}`"
              type="checkbox"
              class="h-5 w-5 accent-primary"
              :checked="row.inApp"
              :data-testid="`notification-pref-${row.category}`"
              @change="onToggle(row.category, $event)"
            >
          </label>
          <label :for="`notification-pref-email-${row.category}`" class="flex min-h-11 shrink-0 items-center gap-2 text-xs text-muted-foreground sm:min-h-0">
            {{ t('notifications.preferences.email') }}
            <input
              :id="`notification-pref-email-${row.category}`"
              :data-testid="`notification-pref-email-${row.category}`"
              :aria-label="t('notifications.preferences.emailFor', { category: t(`notifications.categories.${row.category}.label`) })"
              type="checkbox"
              class="h-5 w-5 accent-primary"
              :checked="row.email"
              :disabled="!view.emailAvailable || !view.emailEnabled"
              @change="onEmailToggle(row.category, $event)"
            >
          </label>
          <label :for="`notification-pref-telegram-${row.category}`" class="flex min-h-11 shrink-0 items-center gap-2 text-xs text-muted-foreground sm:min-h-0">
            {{ t('notifications.telegram.boxLabel') }}
            <input
              :id="`notification-pref-telegram-${row.category}`"
              :data-testid="`notification-pref-telegram-${row.category}`"
              :aria-label="t('notifications.telegram.boxFor', { category: t(`notifications.categories.${row.category}.label`) })"
              type="checkbox"
              class="h-5 w-5 accent-primary"
              :checked="row.telegram"
              :disabled="!view.telegramConnected"
              @change="onTelegramToggle(row.category, $event)"
            >
          </label>
        </div>
      </li>
    </ul>
    </div>
    <!-- operator-telegram US-011: the user's Telegram chat, between the categories and the browser section.
         US-012: the page re-reads the preferences when a chat gets connected or is disconnected, because
         the Telegram boxes are switched by `telegramConnected`. -->
    <TelegramSettings @connection-changed="reload()" />
    <!-- US-004: a local browser preference, so it renders whatever the server preferences above do. -->
    <section
      data-testid="settings-browser-approval-notifications"
      class="space-y-2 rounded-md border border-border px-4 py-3"
    >
      <h2 class="text-sm font-semibold">{{ t('notifications.browser.title') }}</h2>
      <label
        v-if="browser.supported.value"
        for="settings-browser-approvals"
        class="flex items-center justify-between gap-4 text-sm"
      >
        <span>{{ t('notifications.browser.approvals') }}</span>
        <input
          id="settings-browser-approvals"
          type="checkbox"
          class="h-5 w-5 shrink-0 accent-primary"
          :checked="browser.enabled.value"
          @change="onBrowserApprovalToggle($event)"
        >
      </label>
      <p v-else class="text-sm text-muted-foreground">{{ t('notifications.browser.unsupported') }}</p>
      <p v-if="browser.permissionDenied.value" class="text-sm text-muted-foreground">{{ t('notifications.browser.denied') }}</p>
    </section>
  </div>
</template>
