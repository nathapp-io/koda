import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref } from 'vue'
import { loadSfc, loadSourceModule, mountSfc, mountSetup, webFile } from '../helpers/mount-sfc'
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
  patch?: (body: Record<string, unknown>) => unknown | Promise<unknown>
  delete?: Handler<unknown>
}

/** A $api answering the routes of the section, recording what was asked of it. */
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
  const patch = jest.fn(async (path: string, body: Record<string, unknown>): Promise<unknown> => {
    if (path !== '/me/telegram') throw new Error(`unexpected PATCH ${path}`)
    if (!handlers.patch) throw new Error('no PATCH handler')
    return await handlers.patch(body)
  })
  const remove = jest.fn(async (path: string): Promise<unknown> => {
    if (path !== '/me/telegram') throw new Error(`unexpected DELETE ${path}`)
    if (!handlers.delete) throw new Error('no DELETE handler')
    return await handlers.delete()
  })
  return { $api: { get, post, patch, delete: remove }, get, post, patch, delete: remove }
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
  /**
   * Fires the control's change handler with the DOM element the browser hands it: a real control
   * object, so a handler that puts the control back writes to something the test can read.
   */
  const change = async (id: string, target: Record<string, unknown>): Promise<void> => {
    const node = one(id)
    if (!node) throw new Error(`missing [data-testid="${id}"]`)
    ;(node.props.onChange as (event: unknown) => void)({ target })
    await settle()
  }
  return { app, api, polling, toast, confirm, settle, one, label, click, change }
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
    // The API alone says the code no longer waits: by this browser's clock it still had ten minutes.
    const m = mountTelegram({ get: () => linkSettings(null), post: () => start })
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

  test('a code the API still waits for is kept by a browser whose clock is fast, and by a read that failed', async () => {
    let fail = false
    const m = mountTelegram({
      get: () => {
        if (fail) throw new Error('offline')
        return linkSettings(null, { pendingUntil: past() })
      },
      post: () => ({ ...start, expiresAt: past() }),
    })
    await m.settle()
    await m.click('telegram-connect')
    await m.polling.tick()
    fail = true
    await m.polling.tick()
    await m.settle()

    expect(m.one('telegram-open')).toBeDefined()
    expect(m.one('telegram-expired')).toBeUndefined()
    expect(m.polling.stopped()).toBe(false)
    m.app.unmount()
  })

  test('an old read that answers after Cancel and Connect again does not end the new wait', async () => {
    let hold = false
    const held: Array<(value: unknown) => void> = []
    const m = mountTelegram({
      get: () => hold ? new Promise((resolve) => { held.push(resolve) }) : linkSettings(null, { pendingUntil: future() }),
      post: () => ({ ...start }),
    })
    await m.settle()
    await m.click('telegram-connect')
    hold = true
    const tick = m.polling.tick()
    await m.click('telegram-cancel')
    await m.click('telegram-connect')
    expect(held).toHaveLength(1)

    // The first code was replaced, so at the moment of this old read none waited.
    held[0]?.(linkSettings(null))
    await tick
    await m.settle()
    expect(m.one('telegram-open')).toBeDefined()
    expect(m.one('telegram-expired')).toBeUndefined()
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
    const m = mountTelegram({
      get: () => linkSettings(chat({ blocked: true }), { pendingUntil: future() }), post: () => start,
    })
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

  test('B7: two rapid clicks on Connect post once and the button is disabled while the request is on its way', async () => {
    let release!: (value: TelegramLinkStartView) => void
    const pending = new Promise<TelegramLinkStartView>((resolve) => { release = resolve })
    const m = mountTelegram({ get: () => linkSettings(null), post: () => pending })
    await m.settle()

    const button = m.one('telegram-connect')
    if (!button) throw new Error('missing the connect button')
    ;(button.props.onClick as () => void)()
    ;(button.props.onClick as () => void)()
    await m.settle()

    // The second click is not a second code: one request is on its way and the button says so.
    expect(m.api.post).toHaveBeenCalledTimes(1)
    expect(m.one('telegram-connect')?.props.disabled).toBe(true)

    release(start)
    await m.settle()
    expect(m.label('telegram-command')).toBe(start.command)
    m.app.unmount()
  })

  test('B7: Connect again is disabled while the request is on its way', async () => {
    let release!: (value: TelegramLinkStartView) => void
    const pending = new Promise<TelegramLinkStartView>((resolve) => { release = resolve })
    const m = mountTelegram({ get: () => linkSettings(chat({ blocked: true })), post: () => pending })
    await m.settle()

    await m.click('telegram-connect-again')

    expect(m.api.post).toHaveBeenCalledTimes(1)
    expect(m.one('telegram-connect-again')?.props.disabled).toBe(true)

    release(start)
    await m.settle()
    expect(m.label('telegram-command')).toBe(start.command)
    m.app.unmount()
  })

  test('B8: leaving the page while a code waits stops the reads and forgets the code', async () => {
    const m = mountTelegram({ get: () => linkSettings(null), post: () => start })
    await m.settle()
    await m.click('telegram-connect')
    expect(m.polling.stopped()).toBe(false)

    m.app.unmount()

    // The interval and the visibility listener are gone with the section, and no read is left behind.
    expect(m.polling.stopped()).toBe(true)
    const reads = m.api.get.mock.calls.length
    await m.polling.tick()
    await m.settle()
    expect(m.api.get.mock.calls.length).toBe(reads)
  })

  test('B8: a connect answer that arrives after the page was left does not restart the reads', async () => {
    let release!: (value: TelegramLinkStartView) => void
    const pending = new Promise<TelegramLinkStartView>((resolve) => { release = resolve })
    const m = mountTelegram({ get: () => linkSettings(null), post: () => pending })
    await m.settle()

    const button = m.one('telegram-connect')
    ;(button?.props.onClick as () => void)()
    await m.settle()
    m.app.unmount()

    release(start)
    await m.settle()

    expect(m.polling.stopped()).toBe(true)
  })
})

/**
 * operator-telegram US-012 — the settings of a connected chat and the `connection-changed` the
 * section tells the page about.
 */
describe('TelegramSettings chat settings (US-012)', () => {
  test('AC-7: the minimal text switch patches /me/telegram with minimalText', async () => {
    const m = mountTelegram({
      get: () => linkSettings(chat({ minimalText: false })),
      patch: () => linkSettings(chat({ minimalText: true })),
    })
    await m.settle()

    await m.change('telegram-minimal-text', { checked: true })

    expect(m.api.patch).toHaveBeenCalledWith('/me/telegram', { minimalText: true })
    // The answer is the whole view again, so the switch shows what the API stored.
    expect(m.one('telegram-minimal-text')?.props.checked).toBe(true)
    m.app.unmount()
  })

  test('AC-8: the digest time patches /me/telegram with digestTime', async () => {
    const m = mountTelegram({
      get: () => linkSettings(chat({ digestTime: '08:00' })),
      patch: () => linkSettings(chat({ digestTime: '07:30' })),
    })
    await m.settle()

    await m.change('telegram-digest-time', { value: '07:30' })

    expect(m.api.patch).toHaveBeenCalledWith('/me/telegram', { digestTime: '07:30' })
    expect(m.one('telegram-digest-time')?.props.value).toBe('07:30')
    m.app.unmount()
  })

  test('AC-9: the time zone select patches /me/telegram with timezone', async () => {
    const m = mountTelegram({
      get: () => linkSettings(chat({ timezone: 'UTC' })),
      patch: () => linkSettings(chat({ timezone: 'Asia/Singapore' })),
    })
    await m.settle()

    await m.change('telegram-digest-timezone', { value: 'Asia/Singapore' })

    expect(m.api.patch).toHaveBeenCalledWith('/me/telegram', { timezone: 'Asia/Singapore' })
    expect(m.one('telegram-digest-timezone')?.props.value).toBe('Asia/Singapore')
    m.app.unmount()
  })

  test('AC-9: the select offers the stored zone among the choices', async () => {
    const m = mountTelegram({ get: () => linkSettings(chat({ timezone: 'Asia/Tokyo' })) })
    await m.settle()

    const select = m.one('telegram-digest-timezone')
    if (!select) throw new Error('the section does not offer a time zone select')
    const zones = select.options.map((option) => option.props.value)
    expect(zones).toContain('Asia/Tokyo')
    expect(new Set(zones).size).toBe(zones.length)
    m.app.unmount()
  })

  test('AC-10: the digest time and time zone are disabled while digestEnabled is false', async () => {
    const m = mountTelegram({ get: () => linkSettings(chat({ digestEnabled: false })) })
    await m.settle()

    expect(m.one('telegram-digest-time')?.props.disabled).toBe(true)
    expect(m.one('telegram-digest-timezone')?.props.disabled).toBe(true)
    // The switch itself stays usable: it is how the digest is turned back on, so it carries no disabled.
    expect(m.one('telegram-digest-enabled')?.props.disabled).toBeFalsy()
    m.app.unmount()
  })

  test('AC-10: the digest time and time zone are enabled while digestEnabled is true', async () => {
    const m = mountTelegram({ get: () => linkSettings(chat({ digestEnabled: true })) })
    await m.settle()

    expect(m.one('telegram-digest-time')?.props.disabled).toBe(false)
    expect(m.one('telegram-digest-timezone')?.props.disabled).toBe(false)
    m.app.unmount()
  })

  test('the digest switch patches /me/telegram with digestEnabled', async () => {
    const m = mountTelegram({
      get: () => linkSettings(chat({ digestEnabled: true })),
      patch: () => linkSettings(chat({ digestEnabled: false, digestNextAt: null })),
    })
    await m.settle()

    await m.change('telegram-digest-enabled', { checked: false })

    expect(m.api.patch).toHaveBeenCalledWith('/me/telegram', { digestEnabled: false })
    expect(m.one('telegram-digest-enabled')?.props.checked).toBe(false)
    // The digest is off now, so its time and its zone are not the person's to change.
    expect(m.one('telegram-digest-time')?.props.disabled).toBe(true)
    m.app.unmount()
  })

  test('the settings of the chat belong to the connected state only', async () => {
    const m = mountTelegram({ get: () => linkSettings(chat({ blocked: true })) })
    await m.settle()

    expect(m.one('telegram-blocked-panel')).toBeDefined()
    expect(m.one('telegram-minimal-text')).toBeUndefined()
    expect(m.one('telegram-digest-time')).toBeUndefined()
    m.app.unmount()
  })

  test('two changes in a row are written one at a time, and the last answer is what the section shows', async () => {
    let releaseFirst!: (value: TelegramSettingsView) => void
    let releaseSecond!: (value: TelegramSettingsView) => void
    const answers = [
      new Promise<TelegramSettingsView>((resolve) => { releaseFirst = resolve }),
      new Promise<TelegramSettingsView>((resolve) => { releaseSecond = resolve }),
    ]
    let call = 0
    const m = mountTelegram({
      get: () => linkSettings(chat({ minimalText: false, digestEnabled: false })),
      patch: () => answers[call++],
    })
    await m.settle()

    await m.change('telegram-digest-enabled', { checked: true })
    await m.change('telegram-minimal-text', { checked: true })
    // The second change waits for the first: two patches in flight could answer out of order and
    // the slower, older answer would put the section back to settings the API no longer holds.
    expect(m.api.patch).toHaveBeenCalledTimes(1)
    expect(m.api.patch).toHaveBeenCalledWith('/me/telegram', { digestEnabled: true })

    releaseFirst(linkSettings(chat({ minimalText: false, digestEnabled: true })))
    await m.settle()
    expect(m.api.patch).toHaveBeenCalledTimes(2)
    expect(m.api.patch).toHaveBeenLastCalledWith('/me/telegram', { minimalText: true })

    releaseSecond(linkSettings(chat({ minimalText: true, digestEnabled: true })))
    await m.settle()
    expect(m.one('telegram-minimal-text')?.props.checked).toBe(true)
    expect(m.one('telegram-digest-enabled')?.props.checked).toBe(true)
    m.app.unmount()
  })

  test('AC-11: a failed patch puts the switch back and toasts the text of extractApiError', async () => {
    const failure = Object.assign(new Error('request failed'), {
      data: { ret: 400, message: 'That time zone is unknown' },
    })
    const m = mountTelegram({ get: () => linkSettings(chat({ minimalText: false })), patch: () => { throw failure } })
    await m.settle()

    const target = { checked: true }
    await m.change('telegram-minimal-text', target)

    expect(target.checked).toBe(false)
    expect(m.one('telegram-minimal-text')?.props.checked).toBe(false)
    expect(m.toast.errors).toEqual(['That time zone is unknown'])
    m.app.unmount()
  })

  test('AC-11: a failed patch puts the digest time back', async () => {
    const m = mountTelegram({
      get: () => linkSettings(chat({ digestTime: '08:00' })),
      patch: () => { throw new Error('nope') },
    })
    await m.settle()

    const target = { value: '07:30' }
    await m.change('telegram-digest-time', target)

    expect(target.value).toBe('08:00')
    expect(m.toast.errors).toEqual(['nope'])
    m.app.unmount()
  })

  test('AC-11: a failed patch puts the time zone back', async () => {
    const m = mountTelegram({
      get: () => linkSettings(chat({ timezone: 'UTC' })),
      patch: () => { throw new Error('nope') },
    })
    await m.settle()

    const target = { value: 'Asia/Singapore' }
    await m.change('telegram-digest-timezone', target)

    expect(target.value).toBe('UTC')
    expect(m.toast.errors).toEqual(['nope'])
    m.app.unmount()
  })

  test('AC-6: a read that ends the wait with a connected chat emits connection-changed once', async () => {
    const start: TelegramLinkStartView = { url: 'https://t.me/koda_bot?start=Xy9', command: '/start Xy9', expiresAt: future() }
    let answer: TelegramSettingsView = linkSettings(null)
    const m = mountTelegram({ get: () => answer, post: () => start })
    await m.settle()
    expect(m.app.emitted('connection-changed')).toHaveLength(0)

    await m.click('telegram-connect')
    expect(m.app.emitted('connection-changed')).toHaveLength(0)

    answer = linkSettings(chat())
    await m.polling.tick()
    await m.settle()
    expect(m.app.emitted('connection-changed')).toHaveLength(1)

    // The wait is over: no further read may announce the same connection again.
    await m.polling.run()
    await m.settle()
    expect(m.app.emitted('connection-changed')).toHaveLength(1)
    m.app.unmount()
  })

  test('a disconnect waits for a write still on its way, so its answer cannot bring the link back', async () => {
    let release!: (value: TelegramSettingsView) => void
    const pending = new Promise<TelegramSettingsView>((resolve) => { release = resolve })
    const m = mountTelegram({
      get: () => linkSettings(chat({ minimalText: false })),
      patch: () => pending,
      delete: () => undefined,
    })
    await m.settle()

    await m.change('telegram-minimal-text', { checked: true })
    await m.click('telegram-disconnect')
    // The change is still being written, and its answer is a whole view that still holds the chat:
    // the disconnect waits, so the answer cannot land after the DELETE and put the chat back.
    expect(m.api.delete).not.toHaveBeenCalled()

    release(linkSettings(chat({ minimalText: true })))
    await m.settle()
    expect(m.api.delete).toHaveBeenCalledWith('/me/telegram')
    expect(m.one('telegram-connected')).toBeUndefined()
    expect(m.label('telegram-connect')).toBe('Connect Telegram')
    m.app.unmount()
  })

  test('a change made while the disconnect is on its way is not written, and the DELETE comes last', async () => {
    let releaseFirst!: (value: TelegramSettingsView) => void
    const first = new Promise<TelegramSettingsView>((resolve) => { releaseFirst = resolve })
    let calls = 0
    const m = mountTelegram({
      get: () => linkSettings(chat({ minimalText: false, digestEnabled: true })),
      patch: () => { calls += 1; return calls === 1 ? first : linkSettings(chat({ minimalText: true })) },
      delete: () => undefined,
    })
    await m.settle()

    await m.change('telegram-minimal-text', { checked: true })
    await m.click('telegram-disconnect')
    // The user changes another setting while the disconnect waits for the first patch.
    await m.change('telegram-digest-enabled', { checked: false })
    expect(m.api.delete).not.toHaveBeenCalled()

    releaseFirst(linkSettings(chat({ minimalText: true, digestEnabled: true })))
    await m.settle()

    // No write may be started once the disconnect is under way: a PATCH sent after the DELETE would
    // target a chat that is already gone.
    expect(m.api.patch).toHaveBeenCalledTimes(1)
    expect(m.api.delete).toHaveBeenCalledWith('/me/telegram')
    expect(m.api.delete.mock.invocationCallOrder[0]).toBeGreaterThan(m.api.patch.mock.invocationCallOrder[0])
    expect(m.label('telegram-connect')).toBe('Connect Telegram')
    m.app.unmount()
  })

  test('a refused disconnect leaves the chat connected and its settings writable', async () => {
    const m = mountTelegram({
      get: () => linkSettings(chat({ minimalText: false })),
      patch: () => linkSettings(chat({ minimalText: true })),
      delete: () => { throw new Error('down') },
    })
    await m.settle()

    await m.click('telegram-disconnect')
    expect(m.toast.errors).toEqual(['down'])
    expect(m.label('telegram-connected')).toBe('Connected to @ann')

    // The guard is only for the disconnect itself: a refused one leaves the chat writable.
    await m.change('telegram-minimal-text', { checked: true })
    expect(m.api.patch).toHaveBeenCalledWith('/me/telegram', { minimalText: true })
    m.app.unmount()
  })

  test('B11: a change made while the disconnect is on its way is written once the DELETE is refused', async () => {
    let releaseFirst!: (value: TelegramSettingsView) => void
    const first = new Promise<TelegramSettingsView>((resolve) => { releaseFirst = resolve })
    const m = mountTelegram({
      get: () => linkSettings(chat({ minimalText: false, digestEnabled: true })),
      patch: (body) => (body.minimalText === true ? first : linkSettings(chat({ minimalText: true, digestEnabled: false }))),
      delete: () => { throw new Error('down') },
    })
    await m.settle()

    const minimal = { checked: true }
    await m.change('telegram-minimal-text', minimal)
    await m.click('telegram-disconnect')
    // The user turns the digest off while the disconnect waits for the first change.
    const digest = { checked: false }
    await m.change('telegram-digest-enabled', digest)
    expect(m.api.delete).not.toHaveBeenCalled()

    releaseFirst(linkSettings(chat({ minimalText: true, digestEnabled: true })))
    await m.settle()

    // The DELETE was refused, so the chat is still connected: the change the user made is written
    // instead of leaving the switch showing a value the API never stored.
    expect(m.toast.errors).toEqual(['down'])
    expect(m.api.patch).toHaveBeenLastCalledWith('/me/telegram', { digestEnabled: false })
    expect(m.one('telegram-digest-enabled')?.props.checked).toBe(false)
    m.app.unmount()
  })

  test('AC-6: a disconnect emits connection-changed once', async () => {
    const m = mountTelegram({ get: () => linkSettings(chat()), delete: () => undefined })
    await m.settle()
    expect(m.app.emitted('connection-changed')).toHaveLength(0)

    await m.click('telegram-disconnect')

    expect(m.app.emitted('connection-changed')).toHaveLength(1)
    m.app.unmount()
  })

  test('a blocked link that gets connected again emits connection-changed once', async () => {
    const start: TelegramLinkStartView = { url: 'https://t.me/koda_bot?start=Xy9', command: '/start Xy9', expiresAt: future() }
    let answer: TelegramSettingsView = linkSettings(chat({ blocked: true }))
    const m = mountTelegram({ get: () => answer, post: () => start })
    await m.settle()

    await m.click('telegram-connect-again')
    answer = linkSettings(chat({ blocked: false }))
    await m.polling.tick()
    await m.settle()

    expect(m.app.emitted('connection-changed')).toHaveLength(1)
    m.app.unmount()
  })
})

/**
 * operator-telegram US-011: the composable on its own — one connect request at a time, an answer that
 * belongs to an attempt nobody waits for any more, and the scope its state dies with.
 */
describe('useTelegramSettings single-flight and cleanup (US-011)', () => {
  interface Settings {
    view: { value: TelegramSettingsView | null }
    code: { value: TelegramLinkStartView | null }
    state: { value: string }
    connecting: { value: boolean }
    load: () => Promise<void>
    connect: () => Promise<void>
    cancel: () => void
    disconnect: () => Promise<void>
  }

  function setupComposable(handlers: Handlers) {
    const api = fakeApi(handlers)
    const polling = fakePolling()
    const globals: Record<string, unknown> = { useApi: () => ({ $api: api.$api }) }
    const alias = { '~/composables/useVisiblePolling': polling.module, '~/composables/useApi': apiModule }
    const { useTelegramSettings } = loadSourceModule(composable, globals, alias)
    let settings: Settings | undefined
    const mounted = mountSetup(() => { settings = (useTelegramSettings as () => Settings)() })
    if (settings === undefined) throw new Error('the composable was not created')
    return { settings, api, polling, mounted }
  }

  const answer: TelegramLinkStartView = {
    url: 'https://t.me/koda_bot?start=Xy9', command: '/start Xy9', expiresAt: future(),
  }

  test('B7: a connect answer that lands after Cancel shows no code and starts no reads', async () => {
    let release!: (value: TelegramLinkStartView) => void
    const pending = new Promise<TelegramLinkStartView>((resolve) => { release = resolve })
    const c = setupComposable({ get: () => linkSettings(null), post: () => pending })
    await c.settings.load()

    const attempt = c.settings.connect()
    expect(c.settings.connecting.value).toBe(true)
    c.settings.cancel()
    expect(c.settings.connecting.value).toBe(false)

    release(answer)
    await attempt
    await settle()

    expect(c.settings.code.value).toBeNull()
    expect(c.settings.state.value).toBe('not-connected')
    expect(c.polling.stopped()).toBe(true)
    c.mounted.unmount()
  })

  test('B8: a code waiting when the scope is disposed is forgotten and the reads stop', async () => {
    const c = setupComposable({ get: () => linkSettings(null), post: () => answer })
    await c.settings.load()
    await c.settings.connect()
    expect(c.settings.code.value).not.toBeNull()
    expect(c.polling.stopped()).toBe(false)

    c.mounted.unmount()

    expect(c.settings.code.value).toBeNull()
    expect(c.polling.stopped()).toBe(true)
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
