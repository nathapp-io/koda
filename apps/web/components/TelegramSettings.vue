<script setup lang="ts">
import { onMounted } from 'vue'
import { extractApiError } from '~/composables/useApi'

/**
 * operator-telegram US-011: the Telegram chat of the signed-in user, on `/settings/notifications`.
 * Its calls and state live in `useTelegramSettings`; the section only renders the state and asks.
 */
const { t } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()
const { state, link, code, expired, load, connect, cancel, disconnect } = useTelegramSettings()

onMounted(() => { void load() })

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
      class="flex flex-wrap items-center justify-between gap-2"
    >
      <p data-testid="telegram-connected" class="text-sm">
        {{ t('notifications.telegram.connected', { chatName: link.chatName }) }}
      </p>
      <Button data-testid="telegram-disconnect" type="button" variant="outline" @click="onDisconnect">
        {{ t('notifications.telegram.disconnect') }}
      </Button>
    </div>
    <div v-else-if="state === 'blocked' && link !== null" data-testid="telegram-blocked-panel" class="space-y-2">
      <p data-testid="telegram-blocked" class="text-sm text-status-rejected">
        {{ t('notifications.telegram.blocked', { chatName: link.chatName }) }}
      </p>
      <div class="flex flex-wrap gap-2">
        <Button data-testid="telegram-connect-again" type="button" @click="onConnect">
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
      <Button data-testid="telegram-connect" type="button" @click="onConnect">
        {{ t('notifications.telegram.connect') }}
      </Button>
    </div>
  </section>
</template>
