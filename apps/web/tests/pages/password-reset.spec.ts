import { beforeEach, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { ApiError } from '~/composables/useApi'
import en from '../../i18n/locales/en.json'

const requestReset = jest.fn<() => Promise<void>>()
const confirmReset = jest.fn<() => Promise<{ hasPasskeys: boolean }>>()
const navigateTo = jest.fn()
const error = jest.fn()

/** The real English sentence for a key; a key the catalogue does not carry is a broken test, not a pass. */
function realEn(key: string): string {
  const found = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en as unknown)
  if (typeof found !== 'string') throw new Error(`missing en locale key: ${key}`)
  return found
}

function page(name: string, query: Record<string, string> = {}, t?: (key: string) => string) {
  return mountSfc(webFile('pages', `${name}.vue`), {
    globals: { useI18n: () => ({ t: t ?? ((k: string) => k === 'auth.forgot.backToSignIn' ? 'Back to sign in' : k) }), useHead: () => undefined, useRoute: () => ({ params: { token: 'tok' }, query }), navigateTo, useAppToast: () => ({ error }), useAuth: () => ({ login: jest.fn() }), useRegistrationStatus: () => ({ open: false, load: jest.fn() }), onMounted: () => undefined },
    alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ requestReset, confirmReset }) } },
    components: { Button: { template: '<button><slot /></button>' }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }, FormField: { template: '<div><slot :componentField="{}" /></div>' }, FormItem: { template: '<div><slot /></div>' }, FormLabel: { template: '<label><slot /></label>' }, FormControl: { template: '<div><slot /></div>' }, FormMessage: { template: '<div />' }, Input: { template: '<input />' } },
  })
}
async function submit(m: ReturnType<typeof page>, fields: Record<string, string>) {
  for (const [id, value] of Object.entries(fields)) {
    const input = m.find('input').find(n => n.props.id === id)
    if (!input) throw new Error(`Missing ${id}`)
    ;(input.props.onInput as (e: unknown) => void)({ target: { value } })
  }
  await nextTick()
  const form = m.one('form')
  if (!form) throw new Error('Missing form')
  ;(form.props.onSubmit as (e: unknown) => void)({ preventDefault() {}, stopPropagation() {} })
  for (let i = 0; i < 10; i++) { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
}
beforeEach(() => { requestReset.mockReset().mockResolvedValue(); confirmReset.mockReset().mockResolvedValue({ hasPasskeys: false }); navigateTo.mockReset(); error.mockReset() })
test('AC-3 forgot page links back to sign in before submit', () => {
  const m = page('forgot-password')
  const link = m.find('a').find(n => n.props['data-testid'] === 'forgot-back-to-login')
  expect(link).toBeDefined()
  expect(link?.props.href).toBe('/login')
  expect(link ? m.textOf(link) : '').toBe('Back to sign in')
  m.unmount()
})
test('AC-4 forgot page keeps sign-in link after successful request', async () => {
  const m = page('forgot-password'); await submit(m, { email: 'a@b.com' })
  const link = m.find('a').find(n => n.props['data-testid'] === 'forgot-back-to-login')
  expect(m.text()).toContain('auth.forgot.checkEmail')
  expect(link).toBeDefined()
  expect(link?.props.href).toBe('/login')
  expect(link ? m.textOf(link) : '').toBe('Back to sign in')
  m.unmount()
})
test.each(['resolved', 'rejected'])('AC-3/4 forgot feedback after %s request', async outcome => {
  if (outcome === 'rejected') requestReset.mockRejectedValue(new Error('offline'))
  const m = page('forgot-password'); await submit(m, { email: 'a@b.com' })
  expect(requestReset).toHaveBeenCalledWith('a@b.com'); expect(m.text()).toContain('auth.forgot.checkEmail'); m.unmount()
})
test('AC-5 token and success navigation', async () => {
  const m = page('reset-password/[token]'); await submit(m, { newPassword: 'NewPass1!', confirmNewPassword: 'NewPass1!' })
  expect(confirmReset).toHaveBeenCalledWith('tok', 'NewPass1!'); expect(navigateTo).toHaveBeenCalledWith('/login?reset=1'); m.unmount()
})
test.each([{ status: 400 }, new ApiError(-2, 'invalid'), new ApiError(400, 'invalid')])('AC-6 invalid link recovery %p', async failure => {
  confirmReset.mockRejectedValue(failure); const m = page('reset-password/[token]'); await submit(m, { newPassword: 'NewPass1!', confirmNewPassword: 'NewPass1!' })
  expect(m.text()).toContain('auth.reset.invalid'); expect(m.find('a').some(n => n.props.href === '/forgot-password')).toBe(true); m.unmount()
})
/**
 * B3: the API's field-validation envelope (`{ ret: -2, errors: { newPassword: [...] } }`, the
 * `@nathapp/nestjs-common` default formatter) is not a dead link — the token is still usable, so the form
 * stays and the message shows on the field. The token-refusal envelope carries no `errors` at all.
 */
test.each([
  ['ApiError', new ApiError(-2, 'Validation failed', { newPassword: ['Password must contain an uppercase letter'] })],
  ['raw fetch error', { status: 400, data: { ret: -2, message: 'Validation failed', errors: { newPassword: ['Password must contain an uppercase letter'] } } }],
])('B3: a %s field validation failure keeps the form and shows the newPassword message', async (_shape, failure) => {
  confirmReset.mockRejectedValue(failure)
  const m = page('reset-password/[token]'); await submit(m, { newPassword: 'lowercase1!', confirmNewPassword: 'lowercase1!' })
  expect(confirmReset).toHaveBeenCalledWith('tok', 'lowercase1!')
  expect(m.text()).toContain('Password must contain an uppercase letter')
  expect(m.text()).not.toContain('auth.reset.invalid')
  expect(m.one('form')).toBeTruthy()
  expect(navigateTo).not.toHaveBeenCalled()
  m.unmount()
})
test('AC-7 mismatch blocks submission', async () => {
  const m = page('reset-password/[token]'); await submit(m, { newPassword: 'NewPass1!', confirmNewPassword: 'different' })
  expect(confirmReset).not.toHaveBeenCalled(); expect(m.text()).toContain('auth.account.mismatch'); m.unmount()
})
test('AC-8 login has forgot link', () => { const m = page('login'); expect(m.find('a').some(n => n.props.href === '/forgot-password')).toBe(true); m.unmount() })
test('AC-9 login notice only after reset', () => { const a = page('login', { reset: '1' }); expect(a.text()).toContain('auth.reset.loginNotice'); a.unmount(); const b = page('login'); expect(b.text()).not.toContain('auth.reset.loginNotice'); b.unmount() })

/**
 * account-passkeys US-013: the reset page reads the answer's `hasPasskeys`, so the login page can
 * explain that a reset password does not take the account's passkeys away.
 */
test('US-013 AC-1: a reset answer with passkeys navigates to /login?reset=1&passkeys=1', async () => {
  confirmReset.mockResolvedValue({ hasPasskeys: true })
  const m = page('reset-password/[token]'); await submit(m, { newPassword: 'NewPass1!', confirmNewPassword: 'NewPass1!' })
  expect(confirmReset).toHaveBeenCalledWith('tok', 'NewPass1!')
  expect(navigateTo).toHaveBeenCalledWith('/login?reset=1&passkeys=1')
  m.unmount()
})
test('US-013 AC-2: a reset answer without passkeys navigates to /login?reset=1', async () => {
  confirmReset.mockResolvedValue({ hasPasskeys: false })
  const m = page('reset-password/[token]'); await submit(m, { newPassword: 'NewPass1!', confirmNewPassword: 'NewPass1!' })
  expect(confirmReset).toHaveBeenCalledWith('tok', 'NewPass1!')
  expect(navigateTo).toHaveBeenCalledWith('/login?reset=1')
  m.unmount()
})
test('US-013 AC-3: /login?reset=1&passkeys=1 shows the passkey reset notice after the reset notice', () => {
  const m = page('login', { reset: '1', passkeys: '1' }, realEn)
  const text = m.text()
  expect(text).toContain(realEn('auth.reset.loginNotice'))
  expect(text).toContain(realEn('auth.passkeys.resetNotice'))
  expect(text.indexOf(realEn('auth.reset.loginNotice'))).toBeLessThan(text.indexOf(realEn('auth.passkeys.resetNotice')))
  m.unmount()
})
test('US-013 AC-4: /login?reset=1 keeps its single notice and shows no passkey reset notice', () => {
  const m = page('login', { reset: '1' }, realEn)
  expect(m.text()).toContain(realEn('auth.reset.loginNotice'))
  expect(m.text()).not.toContain(realEn('auth.passkeys.resetNotice'))
  m.unmount()
})
test('US-013 AC-4 boundary: passkeys=1 without reset=1 shows no reset notice at all', () => {
  const m = page('login', { passkeys: '1' }, realEn)
  expect(m.text()).not.toContain(realEn('auth.reset.loginNotice'))
  expect(m.text()).not.toContain(realEn('auth.passkeys.resetNotice'))
  m.unmount()
})
