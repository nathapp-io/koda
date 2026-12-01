import { jest, test, expect, beforeEach } from '@jest/globals'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'

interface Status { enabled: boolean; available: boolean; recoveryCodesRemaining: number }
interface Setup { secret: string; otpauthUrl: string; qrCodeDataUrl: string }
const get = jest.fn<(...args: [string]) => Promise<Status>>()
const post = jest.fn<(...args: [string, Record<string, string>]) => Promise<unknown>>()
const error = jest.fn<(message: string) => void>()
const t = jest.fn((key: string, _params?: Record<string, unknown>) => key)
const toastError = (err: unknown): string => err instanceof Error ? err.message : 'unknown error'
const setupResponse: Setup = { secret: 'SECRET123', otpauthUrl: 'otpauth://totp/Koda', qrCodeDataUrl: 'data:image/png;base64,qr' }
const codes = Array.from({ length: 10 }, (_, index) => `CODE-${index}`)
const globals = () => ({ useApi: () => ({ $api: { get, post } }), useI18n: () => ({ t }), useAppToast: () => ({ error }), useRouter: () => ({}), useConfirm: () => ({ confirm: jest.fn() }) })
const components = () => ({
  Button: { template: '<button><slot /></button>' },
  Input: { template: '<input />' },
  TwoFactorSetupPanel: loadSfc(webFile('components', 'TwoFactorSetupPanel.vue'), globals()),
  RecoveryCodesPanel: loadSfc(webFile('components', 'RecoveryCodesPanel.vue'), globals()),
})
const mountAccount = () => mountSfc(webFile('components', 'AccountTwoFactor.vue'), {
  globals: { ...globals(), extractApiError: toastError },
  components: components(),
  alias: { '~/composables/useApi': { extractApiError: toastError } },
})
const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
function fire(node: { props: Record<string, unknown> } | undefined, event = 'onClick', value?: unknown): void {
  const handler = node?.props[event] as ((event: unknown) => void) | undefined
  if (!handler) throw new Error(`Missing ${event}`)
  handler(value)
}
function typeInto(m: ReturnType<typeof mountSfc>, id: string, value: string): void {
  const input = m.one(`[id="${id}"]`)
  if (!input) throw new Error(`Missing input ${id}`)
  const update = input.props['onUpdate:modelValue'] as ((value: string) => void) | undefined
  if (update) update(value)
  else fire(input, 'onInput', { target: { value } })
}
function byText(m: ReturnType<typeof mountSfc>, selector: string, value: string) {
  return m.find(selector).find(node => m.textOf(node) === value)
}

beforeEach(() => {
  get.mockReset().mockResolvedValue({ enabled: false, available: true, recoveryCodesRemaining: 0 })
  post.mockReset().mockResolvedValue(setupResponse)
  error.mockClear(); t.mockClear()
})

test('AC-1 loads account 2FA status on mount', async () => {
  const m = mountAccount(); await settle()
  expect(get).toHaveBeenCalledWith('/auth/2fa')
  m.unmount()
})
test('AC-2 shows the off status and setup action', async () => {
  const m = mountAccount(); await settle()
  expect(m.text()).toContain('auth.twoFactor.statusOff')
  expect(m.one('[data-testid="account-2fa-setup"]')).toBeDefined()
  m.unmount()
})
test('AC-3 shows enabled status and remaining recovery count', async () => {
  get.mockResolvedValue({ enabled: true, available: true, recoveryCodesRemaining: 7 })
  const m = mountAccount(); await settle()
  expect(m.text()).toContain('auth.twoFactor.statusOn')
  expect(t).toHaveBeenCalledWith('auth.twoFactor.codesRemaining', { count: 7 })
  m.unmount()
})
test('AC-4 shows unavailable with no setup action', async () => {
  get.mockResolvedValue({ enabled: false, available: false, recoveryCodesRemaining: 0 })
  const m = mountAccount(); await settle()
  expect(m.text()).toContain('auth.twoFactor.unavailable')
  expect(m.one('[data-testid="account-2fa-setup"]')).toBeUndefined()
  m.unmount()
})
test('AC-5 submits password-confirmed setup', async () => {
  const m = mountAccount(); await settle()
  fire(m.one('[data-testid="account-2fa-setup"]'))
  await settle()
  typeInto(m, 'account-2fa-password', 'Current123!')
  const form = m.one('[data-testid="account-2fa-password-form"]')
  fire(form, 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined })
  await settle()
  expect(post).toHaveBeenCalledWith('/auth/2fa/setup', { password: 'Current123!' })
  m.unmount()
})
test('AC-6 displays setup secret and QR image with translated alt', async () => {
  const m = mountAccount(); await settle()
  fire(m.one('[data-testid="account-2fa-setup"]')); await settle()
  typeInto(m, 'account-2fa-password', 'Current123!')
  fire(m.one('[data-testid="account-2fa-password-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  expect(m.text()).toContain('SECRET123')
  expect(m.find('img')).toContainEqual(expect.objectContaining({ props: expect.objectContaining({ src: setupResponse.qrCodeDataUrl, alt: 'auth.twoFactor.qrAlt' }) }))
  m.unmount()
})
test('AC-7 submits the entered authenticator code', async () => {
  const m = mountAccount(); await settle()
  fire(m.one('[data-testid="account-2fa-setup"]')); await settle()
  typeInto(m, 'account-2fa-password', 'Current123!'); fire(m.one('[data-testid="account-2fa-password-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  typeInto(m, 'account-2fa-code', '654321')
  fire(m.one('[data-testid="account-2fa-code-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  expect(post).toHaveBeenCalledWith('/auth/2fa/enable', { '2fa': '654321' })
  m.unmount()
})
test('AC-8 shows all ten recovery codes after enable', async () => {
  post.mockResolvedValueOnce(setupResponse).mockResolvedValueOnce({ recoveryCodes: codes })
  const m = mountAccount(); await settle()
  fire(m.one('[data-testid="account-2fa-setup"]')); await settle()
  typeInto(m, 'account-2fa-password', 'Current123!'); fire(m.one('[data-testid="account-2fa-password-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  typeInto(m, 'account-2fa-code', '654321'); fire(m.one('[data-testid="account-2fa-code-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  const items = m.find('[data-testid="recovery-code"]')
  expect(items).toHaveLength(10)
  expect(items.map(item => m.textOf(item))).toEqual(codes)
  m.unmount()
})
test('AC-9 copies recovery codes as newline-separated text', async () => {
  const writeText = jest.fn<(value: string) => Promise<void>>().mockResolvedValue()
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } })
  post.mockResolvedValueOnce(setupResponse).mockResolvedValueOnce({ recoveryCodes: codes })
  const m = mountAccount(); await settle()
  fire(m.one('[data-testid="account-2fa-setup"]')); await settle()
  typeInto(m, 'account-2fa-password', 'Current123!'); fire(m.one('[data-testid="account-2fa-password-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  typeInto(m, 'account-2fa-code', '654321'); fire(m.one('[data-testid="account-2fa-code-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  fire(byText(m, 'button', 'auth.twoFactor.copyCodes'))
  expect(writeText).toHaveBeenCalledWith(codes.join('\n'))
  m.unmount()
})
test('AC-10 Done clears recovery codes and reloads status', async () => {
  post.mockResolvedValueOnce(setupResponse).mockResolvedValueOnce({ recoveryCodes: codes })
  const m = mountAccount(); await settle()
  fire(m.one('[data-testid="account-2fa-setup"]')); await settle()
  typeInto(m, 'account-2fa-password', 'Current123!'); fire(m.one('[data-testid="account-2fa-password-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  typeInto(m, 'account-2fa-code', '654321'); fire(m.one('[data-testid="account-2fa-code-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  fire(byText(m, 'button', 'common.done')); await settle()
  expect(m.find('[data-testid="recovery-code"]')).toHaveLength(0)
  expect(get).toHaveBeenCalledTimes(2)
  expect(get).toHaveBeenLastCalledWith('/auth/2fa')
  m.unmount()
})
test('AC-11 reports enable errors and keeps the setup panel visible', async () => {
  post.mockResolvedValueOnce(setupResponse).mockRejectedValueOnce(new Error('incorrect code'))
  const m = mountAccount(); await settle()
  fire(m.one('[data-testid="account-2fa-setup"]')); await settle()
  typeInto(m, 'account-2fa-password', 'Current123!'); fire(m.one('[data-testid="account-2fa-password-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  typeInto(m, 'account-2fa-code', '654321'); fire(m.one('[data-testid="account-2fa-code-form"]'), 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined }); await settle()
  expect(error).toHaveBeenCalledWith('incorrect code')
  expect(m.one('[data-testid="account-2fa-code-form"]')).toBeDefined()
  m.unmount()
})
test('AC-12 renders a retryable status load alert', async () => {
  get.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ enabled: false, available: true, recoveryCodesRemaining: 0 })
  const m = mountAccount(); await settle()
  expect(m.one('[role="alert"]')).toBeDefined()
  expect(m.text()).toContain('auth.twoFactor.loadFailed')
  fire(byText(m, 'button', 'common.retry')); await settle()
  expect(get).toHaveBeenCalledTimes(2)
  expect(get).toHaveBeenLastCalledWith('/auth/2fa')
  m.unmount()
})
test('AC-13 places AccountTwoFactor after password form and before sessions', () => {
  const page = mountSfc(webFile('pages', 'settings', 'account.vue'), {
    globals: { useI18n: () => ({ t: (key: string) => key }), useAppToast: () => ({ success: jest.fn(), error }), useHead: () => undefined, useAuth: () => ({ user: { value: null } }), useApi: () => ({ $api: { patch: jest.fn() } }) },
    components: { Button: { template: '<button><slot /></button>' }, AccountTwoFactor: { template: '<div data-testid="account-two-factor-stub" />' }, AccountSessions: { template: '<div data-testid="account-sessions-stub" />' } },
    alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ changePassword: jest.fn() }), isCurrentPasswordWrong: () => false } },
  })
  const password = page.one('[id="password-form"]')
  const twoFactor = page.one('[data-testid="account-two-factor-stub"]')
  const sessions = page.one('[data-testid="account-sessions-stub"]')
  if (!password || !twoFactor || !sessions || !password.parent || !twoFactor.parent || !sessions.parent) throw new Error('Missing ordered account sections')
  const siblings = password.parent.parent?.children ?? []
  expect(siblings.indexOf(twoFactor)).toBeGreaterThan(siblings.indexOf(password.parent))
  expect(siblings.indexOf(sessions)).toBeGreaterThan(siblings.indexOf(twoFactor))
  page.unmount()
})
