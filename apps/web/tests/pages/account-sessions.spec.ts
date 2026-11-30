import { jest, test, expect, beforeEach } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'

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
const t = jest.fn((key: string, _params?: Record<string, unknown>) => key)
const dateTime = jest.fn((iso: string | null | undefined) => `date:${iso ?? ''}`)
const accountSessionsStub = { template: '<div data-testid="account-sessions-stub" />' }
const mountSessions = () => mountSfc(webFile('components', 'AccountSessions.vue'), {
  globals: { useApi: () => ({ $api: { get } }), useI18n: () => ({ t }), useLocalDates: () => ({ dateTime }) },
  components: {
    Button: { template: '<button><slot /></button>' },
    Badge: { template: '<span><slot /></span>' },
  },
  alias: { '~/lib/local-dates': { useLocalDates: () => ({ dateTime }) } },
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
test('AC-14 places AccountSessions below the password form on the account page', () => {
  const m = mountSfc(webFile('pages', 'settings', 'account.vue'), {
    globals: { useI18n: () => ({ t: (key: string) => key }), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useHead: () => undefined, useAuth: () => ({ user: { value: null } }), useApi: () => ({ $api: { patch: jest.fn() } }) },
    components: { Button: { template: '<button><slot /></button>' }, AccountSessions: accountSessionsStub },
    alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ changePassword: jest.fn() }), isCurrentPasswordWrong: () => false } },
  })
  const password = m.one('[id="password-form"]')
  const sessions = m.one('[data-testid="account-sessions-stub"]')
  if (!password || !sessions || !password.parent) throw new Error('Expected password form and sessions section')
  const pageSection = sessions.parent
  const profile = m.one('[id="profile-form"]')
  expect(pageSection?.props.class).toBe('max-w-3xl space-y-8')
  expect(profile?.parent?.props.class).toContain('max-w-md')
  expect(password.parent.props.class).toContain('max-w-md')
  expect(pageSection?.children.indexOf(sessions)).toBeGreaterThan(pageSection?.children.indexOf(password.parent))
  m.unmount()
})
