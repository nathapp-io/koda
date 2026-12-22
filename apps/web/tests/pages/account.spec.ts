import { uiStubs } from '../helpers/fleet-harness'
import { jest, test, expect, beforeEach } from '@jest/globals'
import { nextTick, reactive } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { ApiError } from '~/composables/useApi'
import { isCurrentPasswordWrong } from '~/composables/usePasswordActions'
import zh from '../../i18n/locales/zh.json'

const changePassword = jest.fn<() => Promise<void>>()
const profilePatch = jest.fn(async () => ({ name: 'Ann' }))
const authUser = { value: { id: 'user-1', email: 'ann@example.com', name: 'Ann' } }
const success = jest.fn()
const error = jest.fn()
const route = reactive({ query: {} as Record<string, unknown> })
const replace = jest.fn(async ({ query }: { query: Record<string, unknown> }) => { route.query = query })
const page = (translate: (key: string) => string = key => key) => mountSfc(webFile('pages', 'settings', 'account.vue'), {
  globals: { useRoute: () => route, useRouter: () => ({ replace }), useI18n: () => ({ t: translate }), useAppToast: () => ({ success, error }), useHead: () => undefined, useAuth: () => ({ user: authUser }), useApi: () => ({ $api: { patch: profilePatch } }) },
  components: { ...uiStubs, Button: { template: '<button><slot /></button>' }, AccountTwoFactor: { template: '<div data-testid="account-two-factor-stub" />' }, AccountPasskeys: { template: '<div data-testid="account-passkeys-stub" />' }, AccountSessions: { template: '<div data-testid="account-sessions-stub" />' } },
  // Only the transport is stubbed: the page keeps the real wrong-password predicate,
  // so AC-8/AC-9 exercise the mapping from ApiError/HTTP status to the field error.
  alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ changePassword }), isCurrentPasswordWrong } },
})
async function fill(m: ReturnType<typeof page>, confirm = 'New-password1', newValue = 'New-password1') {
  for (const [id, value] of [['currentPassword', 'old-password'], ['newPassword', newValue], ['confirmNewPassword', confirm]]) {
    const input = m.one(`#${id}`) ?? m.find('input').find(n => n.props.id === id)
    if (!input) throw new Error(`Missing input ${id}`)
    const onInput = input.props.onInput as (e: unknown) => void
    onInput({ target: { value } })
  }
  await nextTick()
}
async function submit(m: ReturnType<typeof page>) {
  const form = m.one('[id="password-form"]')
  if (!form) throw new Error('Missing form')
  const onSubmit = form.props.onSubmit as (e: unknown) => void
  onSubmit({ preventDefault: () => undefined, stopPropagation: () => undefined })
  for (let i = 0; i < 10; i++) { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
}
beforeEach(() => { changePassword.mockReset(); changePassword.mockResolvedValue(); profilePatch.mockReset().mockResolvedValue({ name: 'Ann' }); authUser.value.name = 'Ann'; success.mockReset(); error.mockReset() })
test('AC-5 matching passwords submit only current and new', async () => {
  const m = page(); await fill(m); await submit(m)
  expect(changePassword).toHaveBeenCalledTimes(1)
  expect(changePassword).toHaveBeenCalledWith({ currentPassword: 'old-password', newPassword: 'New-password1' })
  m.unmount()
})
test('AC-6 mismatch shows validation and prevents submission', async () => {
  const m = page(); await fill(m, 'different'); await submit(m)
  expect(changePassword).not.toHaveBeenCalled(); expect(m.text()).toContain('auth.account.mismatch'); m.unmount()
})
test('AC-7 success toasts and clears fields', async () => {
  const m = page(); await fill(m); await submit(m)
  expect(success).toHaveBeenCalledWith('auth.account.success')
  expect(['currentPassword', 'newPassword', 'confirmNewPassword'].map(id => m.one(`[id="${id}"]`)?.props.value)).toEqual(['', '', '']); m.unmount()
})
test.each([{ status: 403 }, new ApiError(40003, 'wrong')])('AC-8 wrong password is shown on the current field %p', async (failure) => {
  changePassword.mockRejectedValue(failure)
  const m = page(); await fill(m); await submit(m)
  const field = m.find('input').find(n => n.props.id === 'currentPassword')?.parent
  if (!field) throw new Error('Missing current password field')
  expect(m.textOf(field)).toContain('auth.account.currentPasswordWrong'); expect(error).not.toHaveBeenCalled(); m.unmount()
})
test('validation errors are associated with their password input', async () => {
  const m = page(); await fill(m, 'different'); await submit(m)
  const input = m.find('input').find(n => n.props.id === 'confirmNewPassword')
  expect(input?.props['aria-invalid']).toBe('true')
  expect(input?.props['aria-describedby']).toBe('confirmNewPassword-error')
  expect(m.find('p').find(n => n.props.id === 'confirmNewPassword-error')).toBeDefined()
  m.unmount()
})
test('AC-4 typing abc shows each live rule state', async () => {
  const m = page(); await fill(m, 'abc', 'abc')
  const items = m.find('li')
  expect(items).toHaveLength(5)
  expect(items.map(item => m.textOf(item))).toEqual([
    'auth.account.rules.length auth.account.ruleNotMet',
    'auth.account.rules.lower auth.account.ruleMet',
    'auth.account.rules.upper auth.account.ruleNotMet',
    'auth.account.rules.digit auth.account.ruleNotMet',
    'auth.account.rules.symbol auth.account.ruleNotMet',
  ])
  m.unmount()
})
test('AC-5 every rule status is visible text in its list item', async () => {
  const m = page(); await fill(m, 'abc', 'abc')
  for (const item of m.find('li')) {
    expect(m.textOf(item)).toMatch(/auth\.account\.rule(Met|NotMet)$/)
    expect(item.children.some(node => node.tag === 'span' && /auth\.account\.rule(Met|NotMet)/.test(m.textOf(node)))).toBe(true)
  }
  m.unmount()
})
test('AC-6 and AC-7 weak matching password shows rules error and does not call API', async () => {
  const m = page(); await fill(m, 'password1', 'password1'); await submit(m)
  expect(m.text()).toContain('auth.account.rulesUnmet')
  expect(changePassword).not.toHaveBeenCalled()
  m.unmount()
})
test('AC-8 valid matching password preserves the password-only payload', async () => {
  const m = page(); await fill(m, 'New-password1', 'New-password1')
  expect(m.find('li').map(item => m.textOf(item))).toEqual([
    'auth.account.rules.length auth.account.ruleMet', 'auth.account.rules.lower auth.account.ruleMet',
    'auth.account.rules.upper auth.account.ruleMet', 'auth.account.rules.digit auth.account.ruleMet',
    'auth.account.rules.symbol auth.account.ruleMet',
  ])
  await submit(m)
  expect(changePassword).toHaveBeenCalledTimes(1)
  expect(changePassword).toHaveBeenCalledWith({ currentPassword: 'old-password', newPassword: 'New-password1' })
  m.unmount()
})
test('AC-9 rule labels render Chinese locale values', async () => {
  const account = (zh as unknown as { auth: { account: Record<string, unknown> } }).auth.account
  const translate = (key: string) => {
    const path = key.split('.').slice(2)
    let value: unknown = account
    for (const part of path) value = (value as Record<string, unknown>)[part]
    return String(value)
  }
  const m = page(translate)
  const items = m.find('li')
  expect(items.map(item => m.textOf(item).replace(/(已满足|未满足)$/, '').trim())).toEqual([
    translate('auth.account.rules.length'), translate('auth.account.rules.lower'), translate('auth.account.rules.upper'),
    translate('auth.account.rules.digit'), translate('auth.account.rules.symbol'),
  ])
  m.unmount()
})
test('AC-9 HTTP 500 envelope is shown using extractApiError', async () => {
  const failure = Object.assign(new Error('HTTP 500'), {
    status: 500,
    data: { ret: 50000, message: 'server unavailable' },
  })
  changePassword.mockRejectedValue(failure)
  const m = page(); await fill(m); await submit(m)
  expect(changePassword).toHaveBeenCalledTimes(1)
  expect(error).toHaveBeenCalledWith('server unavailable')
  expect(m.text()).not.toContain('auth.account.currentPasswordWrong')
  m.unmount()
})
