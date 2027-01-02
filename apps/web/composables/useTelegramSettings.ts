import { computed, getCurrentScope, onScopeDispose, ref } from 'vue'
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
 * One connect request at a time: `connecting` is true while the POST is on its way, so the buttons
 * are disabled and a second click is ignored. Cancel and the section leaving the page drop an
 * answer still on its way, so a code the server has already replaced — or one nobody waits for any
 * more — is never shown, and the reads never restart after the wait was given up. Leaving the page
 * also stops the reads and forgets the code: a scope of its own keeps nothing behind.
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
  /** True while a connect request is on its way: the buttons are disabled and a second click is ignored. */
  const connecting = ref(false)
  /** Every read takes a number; only the newest one may touch what the section shows. */
  let generation = 0
  /** One number per connect attempt; an answer that belongs to a cancelled attempt is dropped. */
  let attempt = 0
  /** The settings writes, run in order (see `write`). */
  let writeQueue: Promise<void> = Promise.resolve()
  /** The disconnect on its way, or null: no new settings write may start until it settles. */
  let disconnecting: Promise<void> | null = null
  /** True once the section that owns this state is gone: nothing may be shown or started after it. */
  let disposed = false

  const link = computed(() => view.value?.link ?? null)

  const state = computed<TelegramState>(() => {
    const current = view.value
    if (current === null) return failed.value ? 'error' : 'loading'
    if (!current.available) return 'unavailable'
    if (code.value !== null) return 'waiting'
    if (current.link === null) return 'not-connected'
    return current.link.blocked ? 'blocked' : 'connected'
  })

  /** Reads the settings and answers them; an answer to a read that started earlier is dropped, and so is a failure. */
  async function read(): Promise<TelegramSettingsView | null> {
    const mine = ++generation
    try {
      const answer = await $api.get<TelegramSettingsView>(TELEGRAM_SETTINGS_PATH)
      if (mine !== generation) return null
      view.value = answer
      failed.value = false
      // A chat that is connected ends the wait: the code is not needed any more, and the page reads
      // its category preferences again because its Telegram boxes just became switchable.
      if (answer.link !== null && !answer.link.blocked && code.value !== null) {
        code.value = null
        poller.stop()
        hooks.onConnectionChanged?.()
      }
      return answer
    } catch {
      if (mine === generation) failed.value = view.value === null
      return null
    }
  }

  /** The code ran out. A chat that is still blocked goes back to Blocked, not to the expired sentence. */
  function expire(): void {
    code.value = null
    expired.value = link.value === null
    poller.stop()
  }

  /**
   * One tick of the poll: read the settings again, then give up on a code that ran out. The API says
   * whether the code still waits (`pendingUntil`), so a browser clock that is off changes nothing. Only a
   * read that started while this very code was shown decides: an older one may not know the code yet.
   */
  async function poll(): Promise<void> {
    const pending = code.value
    const answer = await read()
    if (answer === null || pending === null || code.value !== pending) return
    if (answer.pendingUntil === null) expire()
  }

  const load = async (): Promise<void> => { await read() }

  const poller = useVisiblePolling(poll, TELEGRAM_POLL_MS)

  /**
   * Posts the browser's own time zone; the answer holds the code, and the wait begins. A request
   * already on its way is not replaced by a second one: two posts would replace one another's code and
   * the older answer could show a code the server has already invalidated.
   */
  async function connect(): Promise<void> {
    if (connecting.value || disposed) return
    connecting.value = true
    const mine = ++attempt
    try {
      const answer = await $api.post<TelegramLinkStartView>(TELEGRAM_LINK_PATH, { timezone: browserTimeZone() })
      // The attempt was cancelled or the section left the page while the answer was on its way: the
      // code is not shown and the reads every 3 s do not start again.
      if (mine !== attempt || disposed) return
      expired.value = false
      code.value = answer
      poller.start()
    } finally {
      if (mine === attempt) connecting.value = false
    }
  }

  /** Forgets the code on this page only: nothing is asked of the API. */
  function cancel(): void {
    // A connect still on its way answers a code nobody waits for any more: its answer is dropped.
    attempt += 1
    connecting.value = false
    code.value = null
    expired.value = false
    poller.stop()
  }

  /**
   * One settings write, queued behind the writes before it: two patches in flight could answer out of
   * order, and the slower, older answer would replace the newer view with settings the API no longer
   * holds. A read still on its way is dropped so it cannot put the old settings back.
   */
  function write(change: TelegramSettingsChange): Promise<void> {
    const request = writeQueue.then(async () => {
      const answer = await $api.patch<TelegramSettingsView>(TELEGRAM_SETTINGS_PATH, { ...change })
      generation += 1
      view.value = answer
      failed.value = false
    })
    writeQueue = request.then(() => undefined, () => undefined)
    return request
  }

  /**
   * US-012: writes one change of the connected chat's settings. The answer is the whole view again,
   * so the section shows what the API stored. Rethrows on failure, so the caller puts its control back.
   *
   * A change made while a disconnect is on its way waits for it to settle. A disconnect that went
   * through leaves no chat to write to, and one that was refused leaves the chat connected — then the
   * change is written, so the control never keeps a value the API did not take.
   */
  function save(change: TelegramSettingsChange): Promise<void> {
    const removal = disconnecting
    if (removal === null) return write(change)
    const settled = (): Promise<void> | undefined => (view.value?.link == null ? undefined : write(change))
    return removal.then(settled, settled)
  }

  /** Ends the connection. A read already on its way is dropped: it would bring the link back. */
  async function disconnect(): Promise<void> {
    // No new write may start while the DELETE is on its way, so waiting for the queue as it is now
    // waits for every change the user made before this: the DELETE is the last request of the connection.
    const removal = (async (): Promise<void> => {
      // A change still waiting to be written would answer with the link that is being removed.
      await writeQueue
      await $api.delete(TELEGRAM_SETTINGS_PATH)
      generation += 1
      if (view.value !== null) view.value = { ...view.value, link: null, pendingUntil: null }
      code.value = null
      expired.value = false
      poller.stop()
      hooks.onConnectionChanged?.()
    })()
    disconnecting = removal
    try {
      await removal
    } finally {
      // A refused DELETE leaves the chat connected and its settings writable again.
      if (disconnecting === removal) disconnecting = null
    }
  }

  /**
   * The section left the page: the 3 s reads stop, the one-time code is forgotten, a read or a
   * connect still on its way is dropped, and a late answer can no longer start the reads again.
   */
  function dispose(): void {
    disposed = true
    attempt += 1
    connecting.value = false
    generation += 1
    code.value = null
    expired.value = false
    poller.stop()
  }

  if (getCurrentScope()) onScopeDispose(dispose)

  return { view, link, code, state, expired, connecting, load, connect, cancel, disconnect, save }
}
