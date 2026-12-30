import { ref } from 'vue'
import { PREFERENCES_PATH } from '~/lib/notification-types'
import type { NotificationCategory, PreferencesView } from '~/lib/notification-types'

/**
 * Fleet S4a §3: notification channel preferences.
 *
 * Every read and every write answers the whole view, so they run one at a time in the order they were
 * asked for: a write still on its way settles before a reload reads, and a reload already on its way
 * settles before a write replaces the view. Otherwise a slow, older answer could put back what a newer
 * save — or the reload after a Telegram chat was disconnected — has already changed (US-012).
 */
export function useNotificationPreferences() {
  const { $api } = useApi()
  const view = ref<PreferencesView>({ emailAvailable: false, emailEnabled: false, telegramConnected: false, items: [] })
  const pending = ref(false)
  /** The tail of the chain: the next read or write starts when this one settles, whatever its outcome. */
  let queue: Promise<void> = Promise.resolve()

  /** Runs one task after the ones before it; the next task of the chain waits for this one either way. */
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  async function load(): Promise<void> {
    pending.value = true
    try {
      // The reload waits for the writes before it, so it reads what they left; a slow answer to an
      // older write therefore cannot land after this read and bring a switched-off box back.
      view.value = await enqueue(() => $api.get<PreferencesView>(PREFERENCES_PATH))
    } finally {
      pending.value = false
    }
  }

  /** Queue writes so each full-view response includes all preceding preference updates. */
  function update(body: Record<string, unknown>): Promise<void> {
    return enqueue(async () => {
      view.value = await $api.put<PreferencesView>(PREFERENCES_PATH, body)
    })
  }

  /** Rethrows on failure; the page reports it and keeps the previous view. */
  function setInApp(category: NotificationCategory, inApp: boolean): Promise<void> {
    return update({ items: [{ category, inApp }] })
  }

  function setEmail(category: NotificationCategory, email: boolean): Promise<void> {
    return update({ items: [{ category, email }] })
  }

  /** operator-telegram US-012: the third box of a category row; the answer is the whole view again. */
  function setTelegram(category: NotificationCategory, telegram: boolean): Promise<void> {
    return update({ items: [{ category, telegram }] })
  }

  function setEmailEnabled(emailEnabled: boolean): Promise<void> {
    return update({ emailEnabled })
  }

  return { view, pending, load, setInApp, setEmail, setTelegram, setEmailEnabled }
}
