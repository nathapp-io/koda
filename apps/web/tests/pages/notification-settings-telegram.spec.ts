import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref } from 'vue'
import { loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { NotificationCategory, NotificationPreferenceDto, PreferencesView } from '~/lib/notification-types'

/**
 * operator-telegram US-012 — the *Telegram* box of each category on `/settings/notifications`, and
 * the page reading its preferences again when the Telegram section reports a changed connection.
 *
 * The page runs with the real `useNotificationPreferences` so the PUT body is what AC-3 asks about.
 */
const page = webFile('pages', 'settings', 'notifications.vue')
const compositional = webFile('composables', 'useNotificationPreferences.ts')

const ITEMS: NotificationPreferenceDto[] = [
  { category: 'ASSIGNED', inApp: true, email: true, telegram: false },
  { category: 'MENTIONED', inApp: true, email: false, telegram: false },
  { category: 'WATCHED_ACTIVITY', inApp: false, email: true, telegram: false },
  { category: 'FLEET_NEEDS_YOU', inApp: true, email: true, telegram: true },
  { category: 'FLEET_HEALTH', inApp: true, email: false, telegram: true },
]

const view = (over: Partial<PreferencesView> = {}): PreferencesView => ({
  emailAvailable: true, emailEnabled: true, telegramConnected: true, items: ITEMS, ...over,
})

interface Handlers {
  get: () => unknown | Promise<unknown>
  put?: (body: Record<string, unknown>) => unknown | Promise<unknown>
}

function mountPage(handlers: Handlers) {
  const get = jest.fn(async (path: string): Promise<unknown> => {
    if (path !== '/me/notification-preferences') throw new Error(`unexpected GET ${path}`)
    return await handlers.get()
  })
  const put = jest.fn(async (path: string, body: Record<string, unknown>): Promise<unknown> => {
    if (path !== '/me/notification-preferences') throw new Error(`unexpected PUT ${path}`)
    if (!handlers.put) throw new Error('no PUT handler')
    return await handlers.put(body)
  })
  const toast = toastRecorder()
  // US-004: the browser-approval preference is local state and has no Nuxt/browser globals here.
  const browser = { supported: ref(false), enabled: ref(false), permissionDenied: ref(false), toggle: jest.fn(async () => undefined) }
  const globals: Record<string, unknown> = {
    useI18n: () => enI18n(),
    useAppToast: () => toast,
    definePageMeta: () => undefined,
    useApi: () => ({ $api: { get, put } }),
  }
  const alias = { '~/composables/useBrowserApprovalNotificationPreference': { useBrowserApprovalNotificationPreference: () => browser } }
  const { useNotificationPreferences } = loadSourceModule(compositional, globals, alias)
  globals.useNotificationPreferences = useNotificationPreferences
  const app = mountSfc(page, { components: uiStubs, alias, globals })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const telegramBox = (category: string): FakeNode | undefined =>
    app.one(`[data-testid="notification-pref-telegram-${category}"]`)
  /** Fires the control's own change handler the way the browser does. */
  const change = (node: FakeNode, target: Record<string, unknown>): void => {
    const handler = node.props.onChange as (event: unknown) => void
    handler({ target })
  }
  /** The Telegram section the page renders; the harness registers a stub that forwards its listeners. */
  const telegramSection = (): FakeNode | undefined => app.one('[data-stub="telegram-settings"]')
  return { app, get, put, toast, settle, telegramBox, change, telegramSection }
}

describe('/settings/notifications Telegram boxes (US-012)', () => {
  test('AC-1: every category row has a Telegram box showing the loaded view value', async () => {
    const p = mountPage({ get: () => view() })
    await p.settle()

    for (const item of ITEMS) {
      const box = p.telegramBox(item.category)
      if (!box) throw new Error(`the ${item.category} row has no Telegram box`)
      expect(box.props.checked).toBe(item.telegram)
    }
    p.app.unmount()
  })

  test('AC-2: the Telegram boxes are disabled while telegramConnected is false', async () => {
    const p = mountPage({ get: () => view({ telegramConnected: false }) })
    await p.settle()

    for (const item of ITEMS) expect(p.telegramBox(item.category)?.props.disabled).toBe(true)
    p.app.unmount()
  })

  test('AC-2: the Telegram boxes can be switched once a chat is connected', async () => {
    const p = mountPage({ get: () => view({ telegramConnected: true }) })
    await p.settle()

    for (const item of ITEMS) expect(p.telegramBox(item.category)?.props.disabled).toBe(false)
    p.app.unmount()
  })

  test('AC-3: a change of the FLEET_HEALTH box puts { items: [{ category: FLEET_HEALTH, telegram: false }] }', async () => {
    const p = mountPage({ get: () => view(), put: () => view() })
    await p.settle()

    const box = p.telegramBox('FLEET_HEALTH')
    if (!box) throw new Error('the FLEET_HEALTH row has no Telegram box')
    p.change(box, { checked: false })
    await p.settle()

    expect(p.put).toHaveBeenCalledWith('/me/notification-preferences', {
      items: [{ category: 'FLEET_HEALTH', telegram: false }],
    })
    p.app.unmount()
  })

  test('AC-4: a failed write puts the box back and toasts the text of extractApiError', async () => {
    const failure = Object.assign(new Error('request failed'), {
      data: { ret: 400, message: 'Could not save your notifications' },
    })
    const p = mountPage({ get: () => view(), put: () => { throw failure } })
    await p.settle()

    const box = p.telegramBox('FLEET_HEALTH')
    if (!box) throw new Error('the FLEET_HEALTH row has no Telegram box')
    const target = { checked: false }
    p.change(box, target)
    await p.settle()

    expect(target.checked).toBe(true)
    expect(p.telegramBox('FLEET_HEALTH')?.props.checked).toBe(true)
    expect(p.toast.errors).toContain('Could not save your notifications')
    p.app.unmount()
  })

  test('AC-5: the page reads the preferences again when the section emits connection-changed', async () => {
    const p = mountPage({ get: () => view({ telegramConnected: false }) })
    await p.settle()
    expect(p.get).toHaveBeenCalledTimes(1)

    const section = p.telegramSection()
    if (!section) throw new Error('the page does not render the Telegram section')
    ;(section.props.onConnectionChanged as () => void)()
    await p.settle()

    expect(p.get).toHaveBeenCalledTimes(2)
    p.app.unmount()
  })

  test('AC-12: the accessible name of each Telegram box holds the name of its category', async () => {
    const p = mountPage({ get: () => view() })
    await p.settle()

    for (const item of ITEMS) {
      const label = enI18n().t(`notifications.categories.${item.category}.label`)
      const box = p.telegramBox(item.category)
      expect(String(box?.props['aria-label'] ?? '')).toContain(label)
    }
    p.app.unmount()
  })
})

/** A category the page has no row for must not read as Telegram being on. */
describe('/settings/notifications Telegram box defaults (US-012)', () => {
  test('a category missing from the view shows its Telegram box off', async () => {
    const p = mountPage({ get: () => view({ items: ITEMS.filter((item) => item.category !== ('MENTIONED' as NotificationCategory)) }) })
    await p.settle()

    expect(p.telegramBox('MENTIONED')?.props.checked).toBe(false)
    p.app.unmount()
  })
})
