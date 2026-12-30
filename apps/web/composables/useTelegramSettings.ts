import { computed, ref } from 'vue'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { browserTimeZone } from '~/lib/fleet-schedules'
import { TELEGRAM_LINK_PATH, TELEGRAM_SETTINGS_PATH } from '~/lib/telegram-types'
import type { TelegramLinkStartView, TelegramSettingsView } from '~/lib/telegram-types'

/** While a code waits, the page reads the settings every 3 s (US-011). */
export const TELEGRAM_POLL_MS = 3_000

/**
 * What the Telegram section of `/settings/notifications` renders (US-011). `loading` is the first
 * read still on its way; `error` is that read having failed, with nothing to keep on the page.
 */
export type TelegramState = 'loading' | 'error' | 'unavailable' | 'not-connected' | 'waiting' | 'connected' | 'blocked'

/**
 * operator-telegram US-011: the user's Telegram chat as the settings section shows it.
 *
 * The answer with the connect code (`url`, `command`) is shown on this page only and never stored,
 * so after a reload the section offers *Connect Telegram* again. The reads run every 3 s while a
 * code waits and the tab is visible, until a read answers a link that is not blocked or the code
 * runs out. A read that fails keeps what the section is showing; only a first read, with nothing
 * to keep, turns into the error state — a failed read never says Telegram is not set up.
 */
export function useTelegramSettings() {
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
      // A chat that is connected ends the wait: the code is not needed any more.
      if (answer.link !== null && !answer.link.blocked && code.value !== null) {
        code.value = null
        poller.stop()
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

  /** Ends the connection. A read already on its way is dropped: it would bring the link back. */
  async function disconnect(): Promise<void> {
    await $api.delete(TELEGRAM_SETTINGS_PATH)
    generation += 1
    if (view.value !== null) view.value = { ...view.value, link: null, pendingUntil: null }
    code.value = null
    expired.value = false
    poller.stop()
  }

  return { view, link, code, state, expired, load: read, connect, cancel, disconnect }
}
