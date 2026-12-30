<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { browserTimeZone, timeZoneChoices } from '~/lib/fleet-schedules'
import type { TelegramSettingsChange } from '~/lib/telegram-types'

/**
 * operator-telegram US-011: the Telegram chat of the signed-in user, on `/settings/notifications`.
 * Its calls and state live in `useTelegramSettings`; the section only renders the state and asks.
 *
 * operator-telegram US-012: the settings of a connected chat are written at once, each change on its
 * own. A failed write puts the control back to the value the view still holds and says why. The
 * section tells the page about a chat that got connected or was disconnected, because the Telegram
 * box of each category is switched by `telegramConnected`.
 */
const emit = defineEmits<{ 'connection-changed': [] }>()
const { t } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()
const { state, link, code, expired, connecting, load, connect, cancel, disconnect, save } = useTelegramSettings({
  onConnectionChanged: () => emit('connection-changed'),
})

onMounted(() => { void load() })

/** The zones the select offers: the browser's, the common ones, and the stored one. */
const zones = computed(() => timeZoneChoices(link.value?.timezone ?? '', browserTimeZone()))

/** A failed post keeps the section as it was: the button stays, and the reason is shown. */
async function onConnect(): Promise<void> {
  try {
    await connect()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

/** Ending the connection is asked about first; a no leaves the chat connected. */
async function onDisconnect(): Promise<void> {
  const approved = await confirm({
    title: t('notifications.telegram.disconnectConfirm'),
    body: t('notifications.telegram.disconnectConfirmBody'),
    confirmLabel: t('notifications.telegram.disconnect'),
    destructive: true,
  })
  if (!approved) return
  try {
    await disconnect()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

/**
 * US-012: saves one change. `revert` puts the control back to what the section is still showing:
 * the change is only shown while it is being written, never after the API refused it.
 */
async function onSettingsChange(change: TelegramSettingsChange, revert: () => void): Promise<void> {
  try {
    await save(change)
  } catch (err: unknown) {
    revert()
    toast.error(extractApiError(err))
  }
}

async function onMinimalText(event: Event): Promise<void> {
  const box = event.target as HTMLInputElement
  const next = box.checked
  await onSettingsChange({ minimalText: next }, () => { box.checked = link.value?.minimalText ?? false })
}

async function onDigestEnabled(event: Event): Promise<void> {
  const box = event.target as HTMLInputElement
  const next = box.checked
  await onSettingsChange({ digestEnabled: next }, () => { box.checked = link.value?.digestEnabled ?? false })
}

async function onDigestTime(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const next = input.value
  await onSettingsChange({ digestTime: next }, () => { input.value = link.value?.digestTime ?? '' })
}

async function onDigestTimeZone(event: Event): Promise<void> {
  const select = event.target as HTMLSelectElement
  const next = select.value
  await onSettingsChange({ timezone: next }, () => { select.value = link.value?.timezone ?? '' })
}
</script>

<template>
  <section data-testid="telegram-settings" class="space-y-2 rounded-md border border-border px-4 py-3">
    <h2 class="text-sm font-semibold">{{ t('notifications.telegram.title') }}</h2>
    <!-- A first read that failed has nothing to keep: never "Telegram is not set up". -->
    <ErrorState v-if="state === 'error'" @retry="load()" />
    <p v-else-if="state === 'unavailable'" data-testid="telegram-unavailable" class="text-sm text-muted-foreground">
      {{ t('notifications.telegram.unavailable') }}
    </p>
    <div v-else-if="state === 'waiting' && code !== null" data-testid="telegram-waiting" class="space-y-2">
      <p class="text-sm">{{ t('notifications.telegram.waiting') }}</p>
      <div class="flex flex-wrap gap-2">
        <a
          data-testid="telegram-open"
          :href="code.url"
          target="_blank"
          rel="noopener noreferrer"
          class="inline-flex min-h-10 items-center rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground"
        >{{ t('notifications.telegram.openTelegram') }}</a>
        <Button data-testid="telegram-cancel" type="button" variant="outline" @click="cancel()">
          {{ t('common.cancel') }}
        </Button>
      </div>
      <p class="text-xs text-muted-foreground">{{ t('notifications.telegram.commandHint') }}</p>
      <code
        data-testid="telegram-command"
        class="block break-words rounded-md border border-border px-2 py-1 text-xs"
      >{{ code.command }}</code>
    </div>
    <div
      v-else-if="state === 'connected' && link !== null"
      data-testid="telegram-connected-panel"
      class="space-y-3"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p data-testid="telegram-connected" class="text-sm">
          {{ t('notifications.telegram.connected', { chatName: link.chatName }) }}
        </p>
        <Button data-testid="telegram-disconnect" type="button" variant="outline" @click="onDisconnect">
          {{ t('notifications.telegram.disconnect') }}
        </Button>
      </div>
      <!-- US-012: the settings of the connected chat; each change is saved at once. -->
      <label for="telegram-minimal-text" class="flex items-center justify-between gap-4">
        <span class="min-w-0">
          <span class="block text-sm font-medium">{{ t('notifications.telegram.minimalText') }}</span>
          <span class="block text-xs text-muted-foreground">{{ t('notifications.telegram.minimalTextHint') }}</span>
        </span>
        <input
          id="telegram-minimal-text"
          data-testid="telegram-minimal-text"
          type="checkbox"
          class="h-5 w-5 shrink-0 accent-primary"
          :aria-label="t('notifications.telegram.minimalText')"
          :checked="link.minimalText"
          @change="onMinimalText($event)"
        >
      </label>
      <label for="telegram-digest-enabled" class="flex items-center justify-between gap-4">
        <span class="min-w-0">
          <span class="block text-sm font-medium">{{ t('notifications.telegram.digest') }}</span>
          <span class="block text-xs text-muted-foreground">{{ t('notifications.telegram.digestHint') }}</span>
        </span>
        <input
          id="telegram-digest-enabled"
          data-testid="telegram-digest-enabled"
          type="checkbox"
          class="h-5 w-5 shrink-0 accent-primary"
          :aria-label="t('notifications.telegram.digest')"
          :checked="link.digestEnabled"
          @change="onDigestEnabled($event)"
        >
      </label>
      <div class="flex flex-wrap items-end gap-3">
        <label for="telegram-digest-time" class="text-xs text-muted-foreground">
          {{ t('notifications.telegram.digestTime') }}
        </label>
        <input
          id="telegram-digest-time"
          data-testid="telegram-digest-time"
          type="time"
          class="min-h-10 rounded-md border border-border bg-background px-3 py-2 text-sm"
          :value="link.digestTime"
          :disabled="!link.digestEnabled"
          @change="onDigestTime($event)"
        >
        <select
          id="telegram-digest-timezone"
          data-testid="telegram-digest-timezone"
          class="min-h-10 rounded-md border border-border bg-background px-3 py-2 text-sm"
          :aria-label="t('notifications.telegram.digestTimeZone')"
          :value="link.timezone"
          :disabled="!link.digestEnabled"
          @change="onDigestTimeZone($event)"
        >
          <option v-for="zone in zones" :key="zone" :value="zone">{{ zone }}</option>
        </select>
      </div>
    </div>
    <div v-else-if="state === 'blocked' && link !== null" data-testid="telegram-blocked-panel" class="space-y-2">
      <p data-testid="telegram-blocked" class="text-sm text-status-rejected">
        {{ t('notifications.telegram.blocked', { chatName: link.chatName }) }}
      </p>
      <div class="flex flex-wrap gap-2">
        <Button data-testid="telegram-connect-again" type="button" :disabled="connecting" @click="onConnect">
          {{ t('notifications.telegram.connectAgain') }}
        </Button>
        <Button data-testid="telegram-disconnect" type="button" variant="outline" @click="onDisconnect">
          {{ t('notifications.telegram.disconnect') }}
        </Button>
      </div>
    </div>
    <div v-else-if="state === 'not-connected'" data-testid="telegram-connect-panel" class="space-y-2">
      <p v-if="expired" data-testid="telegram-expired" class="text-sm text-muted-foreground">
        {{ t('notifications.telegram.expired') }}
      </p>
      <p v-else class="text-sm text-muted-foreground">{{ t('notifications.telegram.notConnected') }}</p>
      <Button data-testid="telegram-connect" type="button" :disabled="connecting" @click="onConnect">
        {{ t('notifications.telegram.connect') }}
      </Button>
    </div>
  </section>
</template>
