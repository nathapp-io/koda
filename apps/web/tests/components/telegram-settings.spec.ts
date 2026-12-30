import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref } from 'vue'
import { loadSfc, loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { browserTimeZone } from '~/lib/fleet-schedules'
import enJson from '../../i18n/locales/en.json'
import zhJson from '../../i18n/locales/zh.json'
import type {
  TelegramLinkSettings, TelegramLinkStartView, TelegramSettingsView,
} from '~/lib/telegram-types'

/**
 * operator-telegram US-011 — the Telegram section of `/settings/notifications`: its five states, the
 * code that is never stored, the 3 s reads while it waits, the disconnect prompt and the texts.
 */
const section = webFile('components', 'TelegramSettings.vue')
const composable = webFile('composables', 'useTelegramSettings.ts')
const page = webFile('pages', 'settings', 'notifications.vue')

const future = (): string => new Date(Date.now() + 10 * 60_000).toISOString()
const past = (): string => new Date(Date.now() - 1_000).toISOString()

const chat = (over: Partial<TelegramLinkSettings> = {}): TelegramLinkSettings => ({
  chatName: '@ann', linkedAt: '2026-10-01T09:00:00.000Z', blocked: false, minimalText: false,
  digestEnabled: true, digestTime: '08:00', timezone: 'UTC', digestNextAt: '2026-10-02T08:00:00.000Z', ...over,
})

const linkSettings = (link: TelegramLinkSettings | null, over: Partial<TelegramSettingsView> = {}): TelegramSettingsView => ({
  available: true, pendingUntil: null, link, ...over,
})

type Handler<T> = () => T | Promise<T>

interface Handlers {
  get?: Handler<unknown>
  post?: (body: Record<string, unknown>) => unknown | Promise<unknown>
  delete?: Handler<unknown>
}

/** A $api answering the two routes of the section, recording what was asked of it. */
function fakeApi(handlers: Handlers) {
  const get = jest.fn(async (path: string): Promise<unknown> => {
    if (path !== '/me/telegram') throw new Error(`unexpected GET ${path}`)
    if (!handlers.get) throw new Error('no GET handler')
    return await handlers.get()
  })
  const post = jest.fn(async (path: string, body: Record<string, unknown>): Promise<unknown> => {
    if (path !== '/me/telegram/link') throw new Error(`unexpected POST ${path}`)
    if (!handlers.post) throw new Error('no POST handler')
    return await handlers.post(body)
  })
  const remove = jest.fn(async (path: string): Promise<unknown> => {
    if (path !== '/me/telegram') throw new Error(`unexpected DELETE ${path}`)
    if (!handlers.delete) throw new Error('no DELETE handler')
    return await handlers.delete()
  })
  return { $api: { get, post, delete: remove }, get, post, delete: remove }
}

interface Poller {
  ms: number
  task: () => Promise<void>
  active: boolean
}

/** The composable's poller: `tick` fires the 3 s interval as a visible tab does, `run` runs its task. */
function fakePolling() {
  const pollers: Poller[] = []
  const module = {
    useVisiblePolling: (task: () => Promise<void>, ms: number) => {
      const entry: Poller = { ms, task, active: false }
      pollers.push(entry)
      return {
        start: () => { entry.active = true },
        stop: () => { entry.active = false },
        runNow: task,
        isActive: () => entry.active,
      }
    },
  }
  const tick = async (): Promise<void> => {
    for (const entry of [...pollers]) if (entry.active) await entry.task()
  }
  const run = async (): Promise<void> => { await pollers[0].task() }
  const stopped = (): boolean => pollers.every((entry) => !entry.active)
  return { module, pollers, tick, run, stopped }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

function mountTelegram(handlers: Handlers, options: { confirm?: (options: Record<string, unknown>) => Promise<boolean> } = {}) {
  const api = fakeApi(handlers)
  const polling = fakePolling()
  const toast = toastRecorder()
  const confirm = options.confirm ?? jest.fn(async () => true)
  const globals: Record<string, unknown> = {
    useI18n: () => enI18n(),
    useAppToast: () => toast,
    useConfirm: () => ({ confirm, settle: () => undefined, current: { value: null } }),
    useApi: () => ({ $api: api.$api }),
  }
  const alias = { '~/composables/useVisiblePolling': polling.module, '~/composables/useApi': apiModule }
  const { useTelegramSettings } = loadSourceModule(composable, globals, alias)
  globals.useTelegramSettings = useTelegramSettings
  const app = mountSfc(section, { components: uiStubs, alias, globals })
  const one = (id: string): FakeNode | undefined => app.one(`[data-testid="${id}"]`)
  const label = (id: string): string => {
    const node = one(id)
    if (!node) throw new Error(`missing [data-testid="${id}"]`)
    return app.textOf(node)
  }
  /** Fires the control's click handler the way a person would: through the button's own event. */
  const click = async (id: string): Promise<void> => {
    const node = one(id)
    if (!node) throw new Error(`missing [data-testid="${id}"]`)
    ;(node.props.onClick as () => void)()
    await settle()
  }
  return { app, api, polling, toast, confirm, settle, one, label, click }
}

describe('TelegramSettings section (US-011)', () => {
  test('AC-1: with available false the section says Telegram is not set up and shows no button', async () => {
    const m = mountTelegram({ get: () => linkSettings(null, { available: false }) })
    await m.settle()

    expect(m.app.text()).toContain('Telegram is not set up on this koda.')
    expect(m.app.find('[data-stub="button"]')).toHaveLength(0)
    m.app.unmount()
  })

  /** The one answer that carries the code: the link and the command the section shows. */
  const start: TelegramLinkStartView = {
    url: 'https://t.me/koda_bot?start=Xy9', command: '/start Xy9', expiresAt: future(),
  }

  test('AC-2: Connect Telegram posts the browser time zone to /me/telegram/link', async () => {
    const m = mountTelegram({ get: () => linkSettings(null), post: () => start })
    await m.settle()

    expect(m.label('telegram-connect')).toBe('Connect Telegram')
    await m.click('telegram-connect')
    expect(m.api.post).toHaveBeenCalledWith('/me/telegram/link', { timezone: browserTimeZone() })
    m.app.unmount()
  })

  test('AC-3: after the post the section links the url in a new tab and shows the command', async () => {
    const m = mountTelegram({ get: () => linkSettings(null), post: () => start })
    await m.settle()
    await m.click('telegram-connect')

    const link = m.one('telegram-open')
    if (!link) throw new Error('the section does not show the Open Telegram link')
    expect(link.props.href).toBe(start.url)
    expect(link.props.target).toBe('_blank')
    expect(link.props.rel).toBe('noopener noreferrer')
    expect(m.app.textOf(link)).toBe('Open Telegram')
    expect(m.label('telegram-command')).toBe(start.command)
    m.app.unmount()
  })

  test('AC-4: while it waits the settings are read again every 3 seconds', async () => {
    const m = mountTelegram({ get: () => linkSettings(null), post: () => start })
    await m.settle()

    expect(m.polling.pollers.map((poller) => poller.ms)).toEqual([3_000])
    // Nothing waits before the code exists, so no read runs every 3 s.
    expect(m.polling.stopped()).toBe(true)
    await m.click('telegram-connect')
    expect(m.polling.stopped()).toBe(false)

    const reads = m.api.get.mock.calls.length
    await m.polling.tick()
    await m.settle()
    expect(m.api.get.mock.calls.length).toBe(reads + 1)
    m.app.unmount()
  })

  test('AC-5: a read answering a link that is not blocked shows the chat and stops the reads', async () => {
    let answer: TelegramSettingsView = linkSettings(null)
    const m = mountTelegram({ get: () => answer, post: () => start })
    await m.settle()
    await m.click('telegram-connect')

    answer = linkSettings(chat({ chatName: '@ann' }))
    await m.polling.tick()
    await m.settle()
    expect(m.label('telegram-connected')).toBe('Connected to @ann')
    expect(m.polling.stopped()).toBe(true)

    const reads = m.api.get.mock.calls.length
    await m.polling.tick()
    await m.settle()
    expect(m.api.get.mock.calls.length).toBe(reads)
    m.app.unmount()
  })

  test('AC-6: an expired code goes back to Connect Telegram with the expired sentence', async () => {
    const m = mountTelegram({ get: () => linkSettings(null), post: () => ({ ...start, expiresAt: past() }) })
    await m.settle()
    await m.click('telegram-connect')
    await m.polling.tick()
    await m.settle()

    expect(m.label('telegram-expired')).toBe('That code has expired. Connect again to get a new one.')
    expect(m.label('telegram-connect')).toBe('Connect Telegram')
    expect(m.one('telegram-open')).toBeUndefined()
    expect(m.polling.stopped()).toBe(true)
    m.app.unmount()
  })

  test('AC-7: Cancel hides the link and the command and stops the reads', async () => {
    const m = mountTelegram({ get: () => linkSettings(null), post: () => start })
    await m.settle()
    await m.click('telegram-connect')
    expect(m.one('telegram-open')).toBeDefined()

    await m.click('telegram-cancel')
    expect(m.one('telegram-open')).toBeUndefined()
    expect(m.app.text()).not.toContain(start.command)
    expect(m.polling.stopped()).toBe(true)
    // The code is forgotten on the page only: nothing is asked of the API.
    expect(m.api.delete).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('AC-8: Disconnect asks through useConfirm and sends no DELETE when the answer is no', async () => {
    const confirm = jest.fn(async (_options: Record<string, unknown>) => false)
    const m = mountTelegram({ get: () => linkSettings(chat()), delete: () => undefined }, { confirm })
    await m.settle()
    await m.click('telegram-disconnect')

    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({ title: 'Disconnect Telegram?' })
    expect(m.api.delete).not.toHaveBeenCalled()
    expect(m.label('telegram-connected')).toBe('Connected to @ann')
    m.app.unmount()
  })

  test('AC-9: Disconnect sends DELETE /me/telegram after a yes and offers Connect Telegram', async () => {
    const m = mountTelegram({ get: () => linkSettings(chat()), delete: () => undefined })
    await m.settle()
    await m.click('telegram-disconnect')

    expect(m.api.delete).toHaveBeenCalledWith('/me/telegram')
    expect(m.label('telegram-connect')).toBe('Connect Telegram')
    expect(m.one('telegram-connected')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-10: a blocked link shows the blocked sentence and Connect again', async () => {
    const m = mountTelegram({ get: () => linkSettings(chat({ blocked: true })) })
    await m.settle()

    expect(m.label('telegram-blocked'))
      .toBe('Telegram refuses messages to @ann. Allow the bot there, then connect again.')
    expect(m.label('telegram-connect-again')).toBe('Connect again')
    expect(m.one('telegram-disconnect')).toBeDefined()
    m.app.unmount()
  })

  test('AC-11: a failed post toasts the text of extractApiError and keeps the button', async () => {
    const failure = Object.assign(new Error('request failed'), {
      data: { ret: 409, message: 'This koda has no Telegram bot token' },
    })
    const m = mountTelegram({ get: () => linkSettings(null), post: () => { throw failure } })
    await m.settle()
    await m.click('telegram-connect')

    expect(m.toast.errors).toEqual(['This koda has no Telegram bot token'])
    expect(m.label('telegram-connect')).toBe('Connect Telegram')
    expect(m.one('telegram-open')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-12: a read that fails keeps the chat the section is showing', async () => {
    let answer: Handler<unknown> = () => linkSettings(chat())
    const m = mountTelegram({ get: () => answer() })
    await m.settle()
    expect(m.label('telegram-connected')).toBe('Connected to @ann')

    answer = () => { throw new Error('Telegram is unreachable') }
    await m.polling.run()
    await m.settle()
    expect(m.label('telegram-connected')).toBe('Connected to @ann')
    expect(m.app.one('[data-stub="error-state"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-13: after Connect again a read that still answers the blocked link keeps the 3 s reads', async () => {
    const m = mountTelegram({ get: () => linkSettings(chat({ blocked: true })), post: () => start })
    await m.settle()
    await m.click('telegram-connect-again')
    expect(m.polling.stopped()).toBe(false)

    const reads = m.api.get.mock.calls.length
    await m.polling.tick()
    await m.settle()
    expect(m.api.get.mock.calls.length).toBe(reads + 1)
    expect(m.polling.stopped()).toBe(false)
    // Still waiting: a blocked link does not end the wait.
    expect(m.one('telegram-open')).toBeDefined()
    m.app.unmount()
  })

  /** Failure handling: a code that runs out while the link is blocked goes back to Blocked. */
  test('an expired code after Connect again goes back to Blocked, not to the expired sentence', async () => {
    const m = mountTelegram({
      get: () => linkSettings(chat({ blocked: true })),
      post: () => ({ ...start, expiresAt: past() }),
    })
    await m.settle()
    await m.click('telegram-connect-again')
    await m.polling.tick()
    await m.settle()

    expect(m.label('telegram-blocked'))
      .toBe('Telegram refuses messages to @ann. Allow the bot there, then connect again.')
    expect(m.one('telegram-expired')).toBeUndefined()
    expect(m.polling.stopped()).toBe(true)
    m.app.unmount()
  })

  /** Failure handling: a first read that fails has nothing to keep, and says nothing about the token. */
  test('a failed first read shows ErrorState with its retry and never that Telegram is not set up', async () => {
    let answer: Handler<unknown> = () => { throw new Error('Telegram is unreachable') }
    const m = mountTelegram({ get: () => answer() })
    await m.settle()

    expect(m.app.one('[data-stub="error-state"]')).toBeDefined()
    expect(m.app.text()).not.toContain('Telegram is not set up')
    expect(m.one('telegram-connect')).toBeUndefined()

    answer = () => linkSettings(null)
    const errorState = m.app.one('[data-stub="error-state"]')
    ;(errorState?.props.onRetry as () => void)()
    await m.settle()
    expect(m.label('telegram-connect')).toBe('Connect Telegram')
    m.app.unmount()
  })
})

/** The notification settings page with the real section registered, for AC-14. */
async function mountPage(handlers: Handlers) {
  const api = fakeApi(handlers)
  const polling = fakePolling()
  const toast = toastRecorder()
  const view = ref({ emailAvailable: true, emailEnabled: true, items: [] })
  const preferences = {
    view, pending: ref(false), load: jest.fn(async () => undefined),
    setInApp: jest.fn(), setEmail: jest.fn(), setEmailEnabled: jest.fn(),
  }
  const browser = {
    supported: ref(true), enabled: ref(false), permissionDenied: ref(false), toggle: jest.fn(async () => undefined),
  }
  const globals: Record<string, unknown> = {
    useI18n: () => enI18n(),
    useAppToast: () => toast,
    useConfirm: () => ({ confirm: jest.fn(async () => true), settle: () => undefined, current: { value: null } }),
    useApi: () => ({ $api: api.$api }),
    definePageMeta: () => undefined,
  }
  const alias: Record<string, unknown> = {
    '~/composables/useVisiblePolling': polling.module,
    '~/composables/useApi': apiModule,
    '~/composables/useNotificationPreferences': { useNotificationPreferences: () => preferences },
    '~/composables/useBrowserApprovalNotificationPreference': { useBrowserApprovalNotificationPreference: () => browser },
  }
  const { useTelegramSettings } = loadSourceModule(composable, globals, alias)
  globals.useTelegramSettings = useTelegramSettings
  const telegram = loadSfc(section, globals, alias)
  const app = mountSfc(page, { components: { ...uiStubs, TelegramSettings: telegram }, alias, globals })
  await settle()
  return { app, api, toast }
}

describe('/settings/notifications Telegram section (US-011)', () => {
  test('AC-14: the page shows the section between the categories and the browser section', async () => {
    const p = await mountPage({ get: () => linkSettings(null, { available: false }) })

    const node = p.app.one('[data-testid="telegram-settings"]')
    if (!node) throw new Error('the page does not render the Telegram section')
    expect(p.app.textOf(node)).toContain('Telegram is not set up on this koda.')

    const text = p.app.text()
    expect(text.indexOf('Assigned to me')).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('Assigned to me')).toBeLessThan(text.indexOf('Telegram is not set up'))
    expect(text.indexOf('Telegram is not set up')).toBeLessThan(text.indexOf('Browser notifications'))
    p.app.unmount()
  })
})

/** Every leaf key of a locale subtree, with its text. */
const leaves = (tree: Record<string, unknown>, prefix = ''): Array<[string, string]> =>
  Object.entries(tree).flatMap(([key, value]) => (
    typeof value === 'string'
      ? [[`${prefix}${key}`, value] as [string, string]]
      : leaves(value as Record<string, unknown>, `${prefix}${key}.`)
  ))

describe('notifications.telegram texts (US-011)', () => {
  test('AC-15: each key under notifications.telegram exists in en.json and zh.json', () => {
    const en = (enJson as { notifications: { telegram?: Record<string, unknown> } }).notifications.telegram
    const zh = (zhJson as { notifications: { telegram?: Record<string, unknown> } }).notifications.telegram
    expect(en).toBeDefined()
    expect(zh).toBeDefined()

    const enKeys = leaves(en ?? {})
    expect(enKeys.length).toBeGreaterThan(8)
    const zhKeys = leaves(zh ?? {})
    expect(zhKeys.map(([key]) => key).sort()).toEqual(enKeys.map(([key]) => key).sort())
    for (const [key, value] of [...enKeys, ...zhKeys]) expect([key, value.trim().length > 0]).toEqual([key, true])
  })
})
