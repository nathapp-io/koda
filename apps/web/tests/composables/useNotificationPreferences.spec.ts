import { afterEach, describe, expect, jest, test } from '@jest/globals'

const g = globalThis as Record<string, unknown>
const ITEMS = [
  { category: 'ASSIGNED', inApp: true, email: true, telegram: false }, { category: 'MENTIONED', inApp: true, email: false, telegram: false },
  { category: 'WATCHED_ACTIVITY', inApp: false, email: true, telegram: false },
  { category: 'FLEET_NEEDS_YOU', inApp: true, email: true, telegram: true }, { category: 'FLEET_HEALTH', inApp: true, email: false, telegram: true },
]
const VIEW = { emailAvailable: true, emailEnabled: true, telegramConnected: true, items: ITEMS }

async function load(api: Record<string, jest.Mock>) {
  g.useApi = () => ({ $api: api })
  return (await import('~/composables/useNotificationPreferences')).useNotificationPreferences()
}

describe('useNotificationPreferences (S4a §3)', () => {
  afterEach(() => { delete g.useApi })

  test('load stores email settings and all category preferences', async () => {
    const get = jest.fn(async () => VIEW)
    const prefs = await load({ get })
    await prefs.load()
    expect(get).toHaveBeenCalledWith('/me/notification-preferences')
    expect(prefs.view.value).toEqual(VIEW)
  })

  test('setInApp PUTs one change and keeps the returned list', async () => {
    const next = ITEMS.map((i) => (i.category === 'MENTIONED' ? { ...i, inApp: false } : i))
    const put = jest.fn(async () => ({ ...VIEW, items: next }))
    const prefs = await load({ get: jest.fn(async () => VIEW), put })
    await prefs.load()
    await prefs.setInApp('MENTIONED', false)
    expect(put).toHaveBeenCalledWith('/me/notification-preferences', { items: [{ category: 'MENTIONED', inApp: false }] })
    expect(prefs.view.value.items).toEqual(next)
  })

  test('setEmail persists only the email field', async () => {
    const put = jest.fn(async () => VIEW)
    const prefs = await load({ get: jest.fn(async () => VIEW), put })
    await prefs.setEmail('MENTIONED', false)
    expect(put).toHaveBeenCalledWith('/me/notification-preferences', { items: [{ category: 'MENTIONED', email: false }] })
  })

  test('setTelegram persists only the telegram field (US-012)', async () => {
    const put = jest.fn(async () => VIEW)
    const prefs = await load({ get: jest.fn(async () => VIEW), put })
    await prefs.setTelegram('FLEET_HEALTH', false)
    expect(put).toHaveBeenCalledWith('/me/notification-preferences', { items: [{ category: 'FLEET_HEALTH', telegram: false }] })
  })

  test('setEmailEnabled persists only the master field', async () => {
    const put = jest.fn(async () => VIEW)
    const prefs = await load({ get: jest.fn(async () => VIEW), put })
    await prefs.setEmailEnabled(false)
    expect(put).toHaveBeenCalledWith('/me/notification-preferences', { emailEnabled: false })
  })

  test('serializes concurrent writes so an older response cannot overwrite the newer view', async () => {
    let resolveFirst!: (value: typeof VIEW) => void
    let resolveSecond!: (value: typeof VIEW) => void
    const firstResponse = new Promise<typeof VIEW>((resolve) => { resolveFirst = resolve })
    const secondResponse = new Promise<typeof VIEW>((resolve) => { resolveSecond = resolve })
    const put = jest.fn()
      .mockReturnValueOnce(firstResponse)
      .mockReturnValueOnce(secondResponse)
    const prefs = await load({ get: jest.fn(async () => VIEW), put })
    await prefs.load()

    const first = prefs.setEmail('MENTIONED', true)
    const second = prefs.setEmailEnabled(false)
    await Promise.resolve()
    expect(put).toHaveBeenCalledTimes(1)
    resolveFirst({ ...VIEW, items: ITEMS.map((item) => item.category === 'MENTIONED' ? { ...item, email: true } : item) })
    await first
    await Promise.resolve()
    expect(put).toHaveBeenCalledTimes(2)
    resolveSecond({ ...VIEW, emailEnabled: false, items: ITEMS.map((item) => item.category === 'MENTIONED' ? { ...item, email: true } : item) })
    await second
    expect(prefs.view.value.emailEnabled).toBe(false)
    expect(prefs.view.value.items.find((item) => item.category === 'MENTIONED')?.email).toBe(true)
  })

  test('US-012: a reload waits for a write still on its way, so its answer is what the view ends with', async () => {
    let resolvePut!: (value: typeof VIEW) => void
    let resolveGet!: (value: typeof VIEW) => void
    const putResponse = new Promise<typeof VIEW>((resolve) => { resolvePut = resolve })
    const getResponse = new Promise<typeof VIEW>((resolve) => { resolveGet = resolve })
    const get = jest.fn()
      .mockReturnValueOnce(VIEW)
      .mockReturnValueOnce(getResponse)
    const put = jest.fn(async () => putResponse)
    const prefs = await load({ get, put })
    await prefs.load()

    const write = prefs.setTelegram('FLEET_HEALTH', false)
    await Promise.resolve()
    // The connection-changed reload arrives while that write is still in flight.
    const reload = prefs.load()
    await Promise.resolve()
    await Promise.resolve()
    expect(get).toHaveBeenCalledTimes(1)

    resolvePut({ ...VIEW, items: ITEMS.map((i) => (i.category === 'FLEET_HEALTH' ? { ...i, telegram: false } : i)) })
    await write
    await Promise.resolve()
    await Promise.resolve()
    expect(get).toHaveBeenCalledTimes(2)

    const afterDisconnect = { ...VIEW, telegramConnected: false, items: ITEMS.map((i) => ({ ...i, telegram: false })) }
    resolveGet(afterDisconnect)
    await reload
    expect(prefs.view.value).toEqual(afterDisconnect)
  })

  test('US-012: a write waits for a reload already on its way, so the older GET cannot replace it', async () => {
    let resolveGet!: (value: typeof VIEW) => void
    const getResponse = new Promise<typeof VIEW>((resolve) => { resolveGet = resolve })
    const get = jest.fn()
      .mockReturnValueOnce(VIEW)
      .mockReturnValueOnce(getResponse)
    const saved = { ...VIEW, items: ITEMS.map((i) => (i.category === 'FLEET_HEALTH' ? { ...i, telegram: true } : i)) }
    const put = jest.fn(async () => saved)
    const prefs = await load({ get, put })
    await prefs.load()

    const reload = prefs.load()
    await Promise.resolve()
    const write = prefs.setTelegram('FLEET_HEALTH', true)
    await Promise.resolve()
    await Promise.resolve()
    // The write must not answer before the read: a slow, older GET would then overwrite it.
    expect(put).not.toHaveBeenCalled()

    resolveGet({ ...VIEW, telegramConnected: false, items: ITEMS.map((i) => ({ ...i, telegram: false })) })
    await reload
    await write
    expect(put).toHaveBeenCalledTimes(1)
    expect(prefs.view.value).toEqual(saved)
  })

  test('a failed PUT rethrows and keeps the previous list', async () => {
    const prefs = await load({ get: jest.fn(async () => VIEW), put: jest.fn(async () => { throw new Error('down') }) })
    await prefs.load()
    await expect(prefs.setInApp('ASSIGNED', false)).rejects.toThrow('down')
    expect(prefs.view.value).toEqual(VIEW)
  })
})
