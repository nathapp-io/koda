/**
 * account-passkeys US-011 — the Passkeys account section: its own list load, the last-used dates
 * and the guidance shown when a passkey cannot be added. The API and the browser wrapper
 * (`lib/passkey-browser`, the only importer of @simplewebauthn/browser) are the seams.
 */
import { uiStubs } from '../helpers/fleet-harness'
import { jest, test, expect, beforeEach } from '@jest/globals'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import { reactive } from 'vue'

interface Passkey {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}

const PAGE_ORIGIN = 'https://koda.test'
const OTHER_ORIGIN = 'https://passkeys.koda.test'

const used: Passkey = {
  id: 'pk-1',
  name: 'MacBook Touch ID',
  createdAt: '2025-01-02T03:04:05.000Z',
  lastUsedAt: '2025-02-03T04:05:06.000Z',
}
const neverUsed: Passkey = {
  id: 'pk-2',
  name: 'Pixel 9',
  createdAt: '2025-01-05T03:04:05.000Z',
  lastUsedAt: null,
}

const get = jest.fn<(...args: [string]) => Promise<unknown>>()
const patch = jest.fn<(...args: [string]) => Promise<unknown>>()
const t = jest.fn((key: string, _params?: Record<string, unknown>) => key)
const dateTime = jest.fn((iso: string | null | undefined) => `date:${iso ?? ''}`)
const pageOrigin = jest.fn<() => string>(() => PAGE_ORIGIN)
const passkeysSupported = jest.fn<() => boolean>(() => true)

let listAnswer: Passkey[] | Error = [used, neverUsed]
let availabilityAnswer: { available: boolean; origin: string | null } = { available: true, origin: PAGE_ORIGIN }

const browser = () => ({ pageOrigin, passkeysSupported })
const childGlobals = () => ({
  useApi: () => ({ $api: { get, patch } }),
  useI18n: () => ({ t }),
  useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
  useLocalDates: () => ({ dateTime }),
  useConfirm: () => ({ confirm: jest.fn() }),
})

const mountPasskeys = () => mountSfc(webFile('components', 'AccountPasskeys.vue'), {
  globals: childGlobals(),
  alias: {
    '~/lib/local-dates': { useLocalDates: () => ({ dateTime }) },
    '~/lib/passkey-browser': browser(),
  },
  components: {
    Button: { template: '<button><slot /></button>' },
    NuxtLink: { template: '<a><slot /></a>' },
  },
})

const accountRoute = reactive({ query: {} as Record<string, unknown> })
const replace = jest.fn(async ({ query }: { query: Record<string, unknown> }) => { accountRoute.query = query })

/** The account page with the real AccountPasskeys registered under its Nuxt auto-import name. */
function mountAccountPage(section: string) {
  accountRoute.query = { section }
  const globals = childGlobals()
  const AccountPasskeys = loadSfc(webFile('components', 'AccountPasskeys.vue'), globals, {
    '~/lib/local-dates': { useLocalDates: () => ({ dateTime }) },
    '~/lib/passkey-browser': browser(),
  })
  return mountSfc(webFile('pages', 'settings', 'account.vue'), {
    globals: { ...globals, useRoute: () => accountRoute, useRouter: () => ({ replace }), useHead: () => undefined, useAuth: () => ({ user: { value: null } }) },
    components: {
      ...uiStubs,
      Button: { template: '<button><slot /></button>' },
      NuxtLink: { template: '<a><slot /></a>' },
      AccountTwoFactor: { template: '<div data-testid="account-two-factor-stub" />' },
      AccountSessions: { template: '<div data-testid="account-sessions-stub" />' },
      AccountPasskeys,
    },
    alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ changePassword: jest.fn() }), isCurrentPasswordWrong: () => false } },
  })
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0))
}
function fireClick(node: { props: Record<string, unknown> } | undefined): void {
  const click = node?.props.onClick as (() => void) | undefined
  if (!click) throw new Error('Missing click handler')
  click()
}
function byText(m: ReturnType<typeof mountSfc>, selector: string, value: string) {
  return m.find(selector).find(node => m.textOf(node) === value)
}
/** The list requests only: the section reads the availability answer separately. */
const listRequests = (): unknown[][] => get.mock.calls.filter(([path]) => path === '/auth/passkeys')

beforeEach(() => {
  listAnswer = [used, neverUsed]
  availabilityAnswer = { available: true, origin: PAGE_ORIGIN }
  get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/auth/passkeys') {
      if (listAnswer instanceof Error) throw listAnswer
      return listAnswer
    }
    if (path === '/auth/passkeys/availability') return availabilityAnswer
    throw new Error(`unexpected GET ${path}`)
  })
  patch.mockReset().mockResolvedValue({})
  t.mockClear()
  dateTime.mockClear()
  pageOrigin.mockReset().mockReturnValue(PAGE_ORIGIN)
  passkeysSupported.mockReset().mockReturnValue(true)
})

test('AC-1: /settings/account?section=passkeys shows the Passkeys section', async () => {
  const page = mountAccountPage('passkeys')
  await settle()

  const tabs = page.find('[data-stub="tabs"]')[0]
  expect(tabs?.props['model-value']).toBe('passkeys')

  const labels = page.find('[data-stub="tabs-trigger"]').map(node => page.textOf(node))
  expect(labels).toContain('auth.account.passkeysTab')
  expect(labels.indexOf('auth.account.passkeysTab')).toBe(labels.indexOf('auth.account.twoFactorTab') + 1)

  const panel = page.find('[data-stub="tabs-content"]').find(node => node.props.value === 'passkeys')
  if (!panel) throw new Error('Missing the passkeys tab panel')
  expect(panel.props['force-mount']).toBe(true)
  expect(page.textOf(panel)).toContain('auth.account.passkeys.title')
  expect(page.textOf(panel)).toContain('MacBook Touch ID')
  page.unmount()
})

test('AC-2: lists the name of each passkey GET /auth/passkeys answered', async () => {
  const m = mountPasskeys(); await settle()
  expect(get).toHaveBeenCalledWith('/auth/passkeys')
  const rows = m.find('[data-testid="account-passkey-row"]')
  expect(rows).toHaveLength(2)
  expect(m.textOf(rows[0])).toContain('MacBook Touch ID')
  expect(m.textOf(rows[1])).toContain('Pixel 9')
  m.unmount()
})

test('AC-3: a passkey with a lastUsedAt shows that date', async () => {
  const m = mountPasskeys(); await settle()
  expect(dateTime).toHaveBeenCalledWith(used.lastUsedAt)
  expect(t).toHaveBeenCalledWith('auth.account.passkeys.lastUsed', { time: `date:${used.lastUsedAt}` })
  const rows = m.find('[data-testid="account-passkey-row"]')
  expect(m.textOf(rows[0])).toContain('auth.account.passkeys.lastUsed')
  m.unmount()
})

test('AC-4: a passkey with lastUsedAt null shows the never used text', async () => {
  const m = mountPasskeys(); await settle()
  const rows = m.find('[data-testid="account-passkey-row"]')
  expect(m.textOf(rows[1])).toContain('auth.account.passkeys.neverUsed')
  expect(m.textOf(rows[1])).not.toContain('auth.account.passkeys.lastUsed')
  m.unmount()
})

test('AC-5: available false shows the auth.passkeys.unavailable text', async () => {
  availabilityAnswer = { available: false, origin: null }
  const m = mountPasskeys(); await settle()
  expect(m.text()).toContain('auth.passkeys.unavailable')
  m.unmount()
})

test('AC-6: available false shows no add button', async () => {
  availabilityAnswer = { available: false, origin: null }
  const m = mountPasskeys(); await settle()
  expect(m.one('[data-testid="account-passkey-add"]')).toBeUndefined()
  m.unmount()
})

test('AC-7: a different origin links to <origin>/settings/account?section=passkeys', async () => {
  availabilityAnswer = { available: true, origin: OTHER_ORIGIN }
  const m = mountPasskeys(); await settle()
  expect(m.text()).toContain('auth.passkeys.otherAddress')
  const link = m.one('[data-testid="account-passkeys-other-address-link"]')
  expect(link?.props.to).toBe(`${OTHER_ORIGIN}/settings/account?section=passkeys`)
  m.unmount()
})

test('AC-8: a different origin shows no add button', async () => {
  availabilityAnswer = { available: true, origin: OTHER_ORIGIN }
  const m = mountPasskeys(); await settle()
  expect(m.one('[data-testid="account-passkey-add"]')).toBeUndefined()
  m.unmount()
})

test('AC-9: an unsupported browser shows the auth.passkeys.unsupported text', async () => {
  passkeysSupported.mockReturnValue(false)
  const m = mountPasskeys(); await settle()
  expect(m.text()).toContain('auth.passkeys.unsupported')
  m.unmount()
})

test('AC-10: an unsupported browser shows no add button', async () => {
  passkeysSupported.mockReturnValue(false)
  const m = mountPasskeys(); await settle()
  expect(m.one('[data-testid="account-passkey-add"]')).toBeUndefined()
  m.unmount()
})

test('AC-11: available false still lists the account passkeys', async () => {
  availabilityAnswer = { available: false, origin: null }
  const m = mountPasskeys(); await settle()
  const rows = m.find('[data-testid="account-passkey-row"]')
  expect(rows).toHaveLength(2)
  expect(m.textOf(rows[0])).toContain('MacBook Touch ID')
  expect(m.textOf(rows[1])).toContain('Pixel 9')
  m.unmount()
})

test('AC-12: a failed list load shows a Retry button that requests the list again', async () => {
  listAnswer = new Error('offline')
  const m = mountPasskeys(); await settle()
  const alert = m.one('[role="alert"]')
  expect(alert).toBeDefined()
  expect(m.textOf(alert ?? m.root)).toContain('auth.account.passkeys.loadFailed')
  expect(listRequests()).toHaveLength(1)

  listAnswer = [used]
  fireClick(byText(m, 'button', 'common.retry')); await settle()
  expect(listRequests()).toHaveLength(2)
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(1)
  expect(m.textOf(m.find('[data-testid="account-passkey-row"]')[0])).toContain('MacBook Touch ID')
  m.unmount()
})

test('offers the add button when passkeys are available at this origin on a supported browser', async () => {
  const m = mountPasskeys(); await settle()
  const add = m.one('[data-testid="account-passkey-add"]')
  expect(add).toBeDefined()
  expect(m.textOf(add ?? m.root)).toBe('auth.account.passkeys.add')
  m.unmount()
})

test('shows the empty text when the account has no passkeys', async () => {
  listAnswer = []
  const m = mountPasskeys(); await settle()
  expect(m.text()).toContain('auth.account.passkeys.empty')
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(0)
  expect(m.one('[data-testid="account-passkey-add"]')).toBeDefined()
  m.unmount()
})

test('shows the loading text until the list answers', async () => {
  const pending: Array<(list: Passkey[]) => void> = []
  get.mockReset().mockImplementation((path: string) => {
    if (path === '/auth/passkeys') return new Promise<Passkey[]>(resolve => { pending.push(resolve) })
    return Promise.resolve(availabilityAnswer)
  })
  const m = mountPasskeys(); await settle()
  expect(m.text()).toContain('auth.account.passkeys.loading')
  expect(m.text()).not.toContain('auth.account.passkeys.empty')
  pending[0]([used]); await settle()
  expect(m.text()).not.toContain('auth.account.passkeys.loading')
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(1)
  m.unmount()
})

test('keeps the passkeys section copy in both locales', async () => {
  const en = await import('../../i18n/locales/en.json')
  const zh = await import('../../i18n/locales/zh.json')
  const enAccount = Object.keys((en.default.auth.account as Record<string, unknown>).passkeys as object).sort()
  const zhAccount = Object.keys((zh.default.auth.account as Record<string, unknown>).passkeys as object).sort()
  expect(enAccount).toEqual(zhAccount)
  expect(enAccount).toEqual(expect.arrayContaining(['title', 'empty', 'neverUsed', 'loading', 'loadFailed', 'lastUsed', 'created', 'add']))
  for (const locale of [en.default, zh.default]) {
    expect((locale.auth.account as Record<string, string>).passkeysTab).toBeTruthy()
    const accountPasskeys = locale.auth.account.passkeys as Record<string, string>
    for (const value of Object.values(accountPasskeys)) expect(value).toBeTruthy()
  }
  expect(Object.keys(en.default.auth.passkeys).sort()).toEqual(Object.keys(zh.default.auth.passkeys).sort())
  for (const key of ['unavailable', 'otherAddress', 'unsupported']) {
    expect((en.default.auth.passkeys as Record<string, string>)[key]).toBeTruthy()
    expect((zh.default.auth.passkeys as Record<string, string>)[key]).toBeTruthy()
  }
})
