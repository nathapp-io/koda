import { computed, ref } from 'vue'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { browserTimeZone } from '~/lib/fleet-schedules'
import { TELEGRAM_LINK_PATH, TELEGRAM_SETTINGS_PATH } from '~/lib/telegram-types'
import type { TelegramLinkStartView, TelegramSettingsChange, TelegramSettingsView } from '~/lib/telegram-types'

/** While a code waits, the page reads the settings every 3 s (US-011). */
export const TELEGRAM_POLL_MS = 3_000

/**
 * What the Telegram section of `/settings/notifications` renders (US-011). `loading` is the first
 * read still on its way; `error` is that read having failed, with nothing to keep on the page.
 */
export type TelegramState = 'loading' | 'error' | 'unavailable' | 'not-connected' | 'waiting' | 'connected' | 'blocked'

/** What the caller hears about besides the state: a chat that got connected, or one that is gone. */
export interface TelegramSettingsHooks {
  onConnectionChanged?: () => void
}

/**
 * operator-telegram US-011: the user's Telegram chat as the settings section shows it.
 *
 * The answer with the connect code (`url`, `command`) is shown on this page only and never stored,
 * so after a reload the section offers *Connect Telegram* again. The reads run every 3 s while a
 * code waits and the tab is visible, until a read answers a link that is not blocked or the code
 * runs out. A read that fails keeps what the section is showing; only a first read, with nothing
 * to keep, turns into the error state — a failed read never says Telegram is not set up.
 *
 * US-012: `save` writes the settings of the connected chat, one change at a time; the answer is the
 * whole view again. `onConnectionChanged` tells the page that a chat got connected (a read ended the
 * wait) or was disconnected, so it reads its category preferences again — the Telegram boxes are
 * switched by `telegramConnected`.
 */
export function useTelegramSettings(hooks: TelegramSettingsHooks = {}) {
  const { $api } = useApi()

  /** Null until the first answer. */
  const view = ref<TelegramSettingsView | null>(null)
  /** The one answer that carries the code; null once it is connected, cancelled or expired. */
  const code = ref<TelegramLinkStartView | null>(null)
  /** True once the code of the last wait ran out: the section says so, once. */
  const expired = ref(false)
  const failed = ref(false)
  /** Every read takes a number; only the newest one may touch what the section shows. */
  let generation = 0
  /** The settings writes, run in order (see `save`). */
  let writeQueue: Promise<void> = Promise.resolve()
  /** Set while a disconnect is on its way: no new settings write may start until it settles. */
  let disconnecting = false

  const link = computed(() => view.value?.link ?? null)

  const state = computed<TelegramState>(() => {
    const current = view.value
    if (current === null) return failed.value ? 'error' : 'loading'
    if (!current.available) return 'unavailable'
    if (code.value !== null) return 'waiting'
    if (current.link === null) return 'not-connected'
    return current.link.blocked ? 'blocked' : 'connected'
  })

  /** Reads the settings; an answer to a read that started earlier is dropped. */
  async function read(): Promise<void> {
    const mine = ++generation
    try {
      const answer = await $api.get<TelegramSettingsView>(TELEGRAM_SETTINGS_PATH)
      if (mine !== generation) return
      view.value = answer
      failed.value = false
      // A chat that is connected ends the wait: the code is not needed any more, and the page reads
      // its category preferences again because its Telegram boxes just became switchable.
      if (answer.link !== null && !answer.link.blocked && code.value !== null) {
        code.value = null
        poller.stop()
        hooks.onConnectionChanged?.()
      }
    } catch {
      if (mine !== generation) return
      failed.value = view.value === null
    }
  }

  /** The code ran out. A chat that is still blocked goes back to Blocked, not to the expired sentence. */
  function expire(): void {
    code.value = null
    expired.value = link.value === null
    poller.stop()
  }

  /** One tick of the poll: read the settings again, then give up on a code that ran out. */
  async function poll(): Promise<void> {
    await read()
    const pending = code.value
    if (pending !== null && Date.now() >= Date.parse(pending.expiresAt)) expire()
  }

  const poller = useVisiblePolling(poll, TELEGRAM_POLL_MS)

  /** Posts the browser's own time zone; the answer holds the code, and the wait begins. */
  async function connect(): Promise<void> {
    const answer = await $api.post<TelegramLinkStartView>(TELEGRAM_LINK_PATH, { timezone: browserTimeZone() })
    expired.value = false
    code.value = answer
    poller.start()
  }

  /** Forgets the code on this page only: nothing is asked of the API. */
  function cancel(): void {
    code.value = null
    expired.value = false
    poller.stop()
  }

  /**
   * US-012: writes one change of the connected chat's settings. The answer is the whole view again,
   * so the section shows what the API stored; a read still on its way is dropped so it cannot put
   * the old settings back. Rethrows on failure, so the caller puts its control back.
   *
   * The writes run one at a time, as the notification preferences do: two patches in flight could
   * answer out of order, and the slower, older answer would then replace the newer view with
   * settings the API no longer holds.
   *
   * Nothing is written once a disconnect has started: the queue `disconnect` waits for would no
   * longer cover the later write, and its PATCH would target a chat that is already gone.
   */
  function save(change: TelegramSettingsChange): Promise<void> {
    if (disconnecting) return Promise.resolve()
    const request = writeQueue.then(async () => {
      const answer = await $api.patch<TelegramSettingsView>(TELEGRAM_SETTINGS_PATH, { ...change })
      generation += 1
      view.value = answer
      failed.value = false
    })
    writeQueue = request.then(() => undefined, () => undefined)
    return request
  }

  /** Ends the connection. A read already on its way is dropped: it would bring the link back. */
  async function disconnect(): Promise<void> {
    // No new write may join the queue from here on, so waiting for the queue as it is now waits for
    // every change the user made before this: the DELETE is the last request of the connection.
    disconnecting = true
    try {
      // A change still waiting to be written would answer with the link that is being removed.
      await writeQueue
      await $api.delete(TELEGRAM_SETTINGS_PATH)
      generation += 1
      if (view.value !== null) view.value = { ...view.value, link: null, pendingUntil: null }
      code.value = null
      expired.value = false
      poller.stop()
      hooks.onConnectionChanged?.()
    } finally {
      // A refused DELETE leaves the chat connected and its settings writable again.
      disconnecting = false
    }
  }

  return { view, link, code, state, expired, load: read, connect, cancel, disconnect, save }
}
