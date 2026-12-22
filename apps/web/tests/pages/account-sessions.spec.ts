import { uiStubs } from '../helpers/fleet-harness'
import { jest, test, expect, beforeEach } from '@jest/globals'
import { mountSfc, loadSfc, webFile } from '../helpers/mount-sfc'
import { reactive } from 'vue'

interface Session {
  id: string
  userAgent: string | null
  ip: string | null
  createdAt: string
  lastActiveAt: string
  current: boolean
}

const chromeAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const first: Session = { id: 'one', userAgent: chromeAgent, ip: '203.0.113.7', createdAt: '2025-01-02T03:04:05.000Z', lastActiveAt: '2025-02-03T04:05:06.000Z', current: true }
const second: Session = { id: 'two', userAgent: null, ip: null, createdAt: '2024-01-02T03:04:05.000Z', lastActiveAt: '2024-02-03T04:05:06.000Z', current: false }
const get = jest.fn<(...args: [string]) => Promise<Session[]>>()
const del = jest.fn<(...args: [string]) => Promise<unknown>>()
const post = jest.fn<(...args: [string]) => Promise<{ revoked: number }>>()
const confirm = jest.fn<(options: { title: string; body?: string; confirmLabel?: string; destructive?: boolean }) => Promise<boolean>>()
const success = jest.fn<(message: string) => void>()
const error = jest.fn<(message: string) => void>()
const t = jest.fn((key: string, _params?: Record<string, unknown>) => key)
const dateTime = jest.fn((iso: string | null | undefined) => `date:${iso ?? ''}`)
const accountSessionsStub = { template: '<div data-testid="account-sessions-stub" />' }
const accountPasskeysStub = { template: '<div data-testid="account-passkeys-stub" />' }
const accountRoute = reactive({ query: {} as Record<string, unknown> })
const accountReplace = jest.fn(async ({ query }: { query: Record<string, unknown> }) => { accountRoute.query = query })
const mountSessions = () => mountSfc(webFile('components', 'AccountSessions.vue'), {
  globals: { useApi: () => ({ $api: { get, delete: del, post } }), useI18n: () => ({ t }), useLocalDates: () => ({ dateTime }), useAppToast: () => ({ success, error }), useConfirm: () => ({ confirm }) },
  alias: { '~/lib/local-dates': { useLocalDates: () => ({ dateTime }) } },
  components: {
    Button: { template: '<button><slot /></button>' },
    Badge: { template: '<span><slot /></span>' },
  },
})

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
}
function fireClick(node: { props: Record<string, unknown> } | undefined): void {
  const click = node?.props.onClick as (() => void) | undefined
  if (!click) throw new Error('Missing click handler')
  click()
}

beforeEach(() => {
  get.mockReset().mockResolvedValue([first, second])
  t.mockClear()
  dateTime.mockClear()
  del.mockReset().mockResolvedValue({})
  post.mockReset().mockResolvedValue({ revoked: 2 })
  confirm.mockReset().mockResolvedValue(true)
  success.mockClear()
  error.mockClear()
})

test('AC-1 loads sessions from the sessions endpoint on mount', async () => {
  const m = mountSessions(); await settle()
  expect(get).toHaveBeenCalledWith('/auth/sessions')
  m.unmount()
})
test('AC-2 displays every returned session as a row in API order', async () => {
  const m = mountSessions(); await settle()
  const rows = m.find('[data-testid="account-session-row"]')
  expect(rows).toHaveLength(2)
  expect(m.textOf(rows[0])).toContain('203.0.113.7')
  expect(m.textOf(rows[1])).toContain('auth.account.sessions.unknownIp')
  m.unmount()
})
test('AC-3 formats a recognized browser and OS through the device translation', async () => {
  const m = mountSessions(); await settle()
  expect(t).toHaveBeenCalledWith('auth.account.sessions.device', { browser: 'Chrome', os: 'Mac OS' })
  m.unmount()
})
test('AC-4 renders the unknown-device label for a null user agent', async () => {
  const m = mountSessions(); await settle()
  expect(m.text()).toContain('auth.account.sessions.unknownDevice')
  m.unmount()
})
test('AC-5 renders a known IP address as text', async () => {
  const m = mountSessions(); await settle()
  expect(m.text()).toContain('203.0.113.7')
  m.unmount()
})
test('AC-6 translates a missing IP address', async () => {
  const m = mountSessions(); await settle()
  expect(m.text()).toContain('auth.account.sessions.unknownIp')
  m.unmount()
})
test('AC-7 formats last activity using useLocalDates', async () => {
  const m = mountSessions(); await settle()
  expect(dateTime).toHaveBeenCalledWith(first.lastActiveAt)
  expect(t).toHaveBeenCalledWith('auth.account.sessions.lastActive', { time: `date:${first.lastActiveAt}` })
  m.unmount()
})
test('AC-8 formats sign-in time using useLocalDates', async () => {
  const m = mountSessions(); await settle()
  expect(dateTime).toHaveBeenCalledWith(first.createdAt)
  expect(t).toHaveBeenCalledWith('auth.account.sessions.signedIn', { time: `date:${first.createdAt}` })
  m.unmount()
})
test('AC-9 marks the current session as this device', async () => {
  const m = mountSessions(); await settle()
  expect(m.text()).toContain('auth.account.sessions.thisDevice')
  m.unmount()
})
test('AC-10 does not offer revoke for the current session', async () => {
  get.mockResolvedValue([first])
  const m = mountSessions(); await settle()
  expect(m.find('[data-testid="account-session-revoke"]')).toHaveLength(0)
  m.unmount()
})
test('AC-11 offers revoke for a non-current session', async () => {
  get.mockResolvedValue([second])
  const m = mountSessions(); await settle()
  expect(m.find('[data-testid="account-session-revoke"]')).toHaveLength(1)
  expect(m.text()).toContain('auth.account.sessions.revoke')
  m.unmount()
})
test('AC-12 displays failed list loads in an alert', async () => {
  get.mockRejectedValue(new Error('offline'))
  const m = mountSessions(); await settle()
  const alert = m.one('[role="alert"]')
  expect(alert).toBeDefined()
  expect(m.textOf(alert ?? m.root)).toContain('auth.account.sessions.loadFailed')
  m.unmount()
})
test('AC-13 retrying a failed list makes another request', async () => {
  get.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([first])
  const m = mountSessions(); await settle()
  const retry = m.find('button').find(button => m.textOf(button) === 'common.retry')
  fireClick(retry); await settle()
  expect(get).toHaveBeenCalledTimes(2)
  expect(get).toHaveBeenNthCalledWith(2, '/auth/sessions')
  m.unmount()
})
test('AC-14 keeps session action keys in both locales', async () => {
  const en = await import('../../i18n/locales/en.json')
  const zh = await import('../../i18n/locales/zh.json')
  const enKeys = Object.keys(en.default.auth.account.sessions).sort()
  const zhKeys = Object.keys(zh.default.auth.account.sessions).sort()
  expect(enKeys).toEqual(zhKeys)
  expect(enKeys).toEqual(expect.arrayContaining(['revokeTitle', 'revoked', 'revokeOthers', 'revokeOthersTitle', 'othersRevoked']))
})

test('AC-1, AC-2, AC-3 confirms the selected row with its device label and destructive action copy', async () => {
  const m = mountSessions(); await settle()
  const buttons = m.find('[data-testid="account-session-revoke"]')
  fireClick(buttons[0]); await settle()
  expect(confirm).toHaveBeenCalledWith({ title: 'auth.account.sessions.revokeTitle', body: 'auth.account.sessions.unknownDevice', confirmLabel: 'auth.account.sessions.revoke', destructive: true })
  m.unmount()
})
test('AC-4, AC-5, AC-6 deletes the selected session, toasts success and reloads', async () => {
  const m = mountSessions(); await settle()
  fireClick(m.find('[data-testid="account-session-revoke"]')[0]); await settle()
  expect(del).toHaveBeenCalledWith('/auth/sessions/two')
  expect(success).toHaveBeenCalledWith('auth.account.sessions.revoked')
  expect(get).toHaveBeenCalledTimes(2)
  m.unmount()
})
test('AC-7 does not delete after canceling confirmation', async () => {
  confirm.mockResolvedValue(false)
  const m = mountSessions(); await settle()
  fireClick(m.find('[data-testid="account-session-revoke"]')[0]); await settle()
  expect(del).not.toHaveBeenCalled()
  m.unmount()
})
test('AC-8 reports a failed single revoke and preserves its row', async () => {
  del.mockRejectedValue(new Error('failed'))
  const m = mountSessions(); await settle()
  fireClick(m.find('[data-testid="account-session-revoke"]')[0]); await settle()
  expect(del).toHaveBeenCalledWith('/auth/sessions/two')
  expect(error).toHaveBeenCalledWith('failed')
  expect(m.find('[data-testid="account-session-row"]')).toHaveLength(2)
  expect(m.text()).toContain('auth.account.sessions.unknownDevice')
  m.unmount()
})
test('AC-9 hides bulk revoke for only the current session but shows it when others are listed', async () => {
  get.mockResolvedValue([first])
  const currentOnly = mountSessions(); await settle()
  expect(currentOnly.find('[data-testid="account-sessions-revoke-others"]')).toHaveLength(0)
  currentOnly.unmount()

  get.mockResolvedValue([first, second])
  const withOther = mountSessions(); await settle()
  expect(withOther.find('[data-testid="account-sessions-revoke-others"]')).toHaveLength(1)
  withOther.unmount()
})
test('AC-10, AC-11, AC-12 confirms and revokes all others using actual response count, then reloads', async () => {
  post.mockResolvedValue({ revoked: 2 })
  const m = mountSessions(); await settle()
  fireClick(m.find('[data-testid="account-sessions-revoke-others"]')[0]); await settle()
  expect(confirm).toHaveBeenCalledWith({ title: 'auth.account.sessions.revokeOthersTitle', confirmLabel: 'auth.account.sessions.revokeOthers', destructive: true })
  expect(post).toHaveBeenCalledWith('/auth/sessions/revoke-others')
  expect(t).toHaveBeenCalledWith('auth.account.sessions.othersRevoked', { count: 2 })
  expect(success).toHaveBeenCalledWith('auth.account.sessions.othersRevoked')
  expect(get).toHaveBeenCalledTimes(2)
  m.unmount()
})
test('AC-13, AC-15 reports a failed bulk revoke and preserves rendered session ids', async () => {
  post.mockRejectedValue(new Error('failed'))
  const m = mountSessions(); await settle()
  const before = m.find('[data-testid="account-session-row"]').map(row => m.textOf(row))
  fireClick(m.find('[data-testid="account-sessions-revoke-others"]')[0]); await settle()
  expect(error).toHaveBeenCalledWith('failed')
  expect(m.find('[data-testid="account-session-row"]').map(row => m.textOf(row))).toEqual(before)
  expect(get).toHaveBeenCalledTimes(1)
  m.unmount()
})

/**
 * Branch fix B2: two actions confirmed in quick succession start two list loads, and the answers can
 * arrive in either order. The older request read the list before the later revoke, so letting its
 * answer land would repaint a device that is already signed out.
 */
test('B2 keeps the newer list load when the older one answers last', async () => {
  const m = mountSessions(); await settle()
  expect(m.find('[data-testid="account-session-row"]')).toHaveLength(2)

  const pending: Array<(sessions: Session[]) => void> = []
  get.mockReset().mockImplementation(() => new Promise<Session[]>(resolve => { pending.push(resolve) }))
  const reload = m.instance()?.expose?.reload as (() => Promise<void>) | undefined
  if (!reload) throw new Error('AccountSessions must expose reload')

  const older = reload()
  const newer = reload()
  await settle()
  if (pending.length !== 2) throw new Error('Expected two in-flight list loads')

  // The newer load answers first, then the older — the reverse of the order they were sent.
  pending[1]([first]); await settle()
  pending[0]([first, second]); await settle()
  await Promise.all([older, newer])

  const rows = m.find('[data-testid="account-session-row"]')
  expect(rows).toHaveLength(1)
  expect(m.textOf(rows[0])).toContain('auth.account.sessions.thisDevice')
  expect(m.find('[data-testid="account-session-revoke"]')).toHaveLength(0)
  m.unmount()
})

/**
 * Branch fix B1: changing the password ends every other session server-side, so the previewed list must
 * be refreshed in place — no navigation, no page reload — or Sign out on a stale row answers 404.
 */
const changePassword = jest.fn<(input: { currentPassword: string; newPassword: string }) => Promise<unknown>>()
function mountAccountPage(): ReturnType<typeof mountSfc> {
  const $api = { get, delete: del, post, patch: jest.fn() }
  const childGlobals = {
    useApi: () => ({ $api }),
    useI18n: () => ({ t }),
    useAppToast: () => ({ success, error }),
    useConfirm: () => ({ confirm }),
  }
  const AccountSessions = loadSfc(webFile('components', 'AccountSessions.vue'), childGlobals, {
    '~/lib/local-dates': { useLocalDates: () => ({ dateTime }) },
  })
  return mountSfc(webFile('pages', 'settings', 'account.vue'), {
    globals: { ...childGlobals, useRoute: () => accountRoute, useRouter: () => ({ replace: accountReplace }), useHead: () => undefined, useAuth: () => ({ user: { value: null } }) },
    components: {
      ...uiStubs,
      Button: { template: '<button><slot /></button>' },
      Badge: { template: '<span><slot /></span>' },
      AccountTwoFactor: { template: '<div data-testid="account-two-factor-stub" />' },
      AccountPasskeys: accountPasskeysStub,
      AccountSessions,
    },
    alias: {
      '~/composables/usePasswordActions': { usePasswordActions: () => ({ changePassword }), isCurrentPasswordWrong: () => false },
    },
  })
}
function typeInto(m: ReturnType<typeof mountSfc>, id: string, value: string): void {
  const input = m.one(`[id="${id}"]`)
  if (!input) throw new Error(`Missing ${id}`)
  ;(input.props.onInput as (event: unknown) => void)({ target: { value } })
}
async function submitPasswordForm(m: ReturnType<typeof mountSfc>): Promise<void> {
  const form = m.one('[id="password-form"]')
  if (!form) throw new Error('Missing password-form')
  ;(form.props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined, stopPropagation: () => undefined })
  await settle(); await settle()
}

test('B1 reloads the session list after a successful password change and keeps only the current row', async () => {
  changePassword.mockReset().mockResolvedValue({})
  // Two live sessions on mount; the password change revokes the other one server-side.
  get.mockReset().mockResolvedValueOnce([first, second]).mockResolvedValueOnce([first])
  const m = mountAccountPage(); await settle()
  expect(m.find('[data-testid="account-session-row"]')).toHaveLength(2)

  typeInto(m, 'currentPassword', 'Current123!Aa')
  typeInto(m, 'newPassword', 'Replacement123!Aa')
  typeInto(m, 'confirmNewPassword', 'Replacement123!Aa')
  await settle()
  await submitPasswordForm(m)

  expect(changePassword).toHaveBeenCalledWith({ currentPassword: 'Current123!Aa', newPassword: 'Replacement123!Aa' })
  expect(get).toHaveBeenCalledTimes(2)
  const rows = m.find('[data-testid="account-session-row"]')
  expect(rows).toHaveLength(1)
  expect(m.textOf(rows[0])).toContain('auth.account.sessions.thisDevice')
  expect(m.find('[data-testid="account-session-revoke"]')).toHaveLength(0)
  m.unmount()
})

test('sessions have their own persistent panel alongside the profile and password tabs', () => {
  const m = mountSfc(webFile('pages', 'settings', 'account.vue'), {
    globals: { useRoute: () => accountRoute, useRouter: () => ({ replace: accountReplace }), useI18n: () => ({ t: (key: string) => key }), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useHead: () => undefined, useAuth: () => ({ user: { value: null } }), useApi: () => ({ $api: { patch: jest.fn() } }) },
    components: { ...uiStubs, Button: { template: '<button><slot /></button>' }, AccountTwoFactor: { template: '<div data-testid="account-two-factor-stub" />' }, AccountPasskeys: accountPasskeysStub, AccountSessions: accountSessionsStub },
    alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ changePassword: jest.fn() }), isCurrentPasswordWrong: () => false } },
  })
  const sessions = m.one('[data-testid="account-sessions-stub"]')
  expect(sessions?.parent?.props.value).toBe('sessions')
  expect(sessions?.parent?.props['force-mount']).toBe(true)
  expect(m.one('[id="profile-form"]')?.parent?.props.value).toBe('profile')
  expect(m.one('[id="password-form"]')?.parent?.props.value).toBe('password')
  m.unmount()
})
