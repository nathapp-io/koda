import { uiStubs } from '../helpers/fleet-harness'
import { jest, test, expect, beforeEach } from '@jest/globals'
import { nextTick, reactive, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

const user = ref<{ id: string; email: string; name?: string } | null>(null)
const patch = jest.fn<(...args: [string, { name: string }]) => Promise<{ name: string }>>()
const success = jest.fn()
const error = jest.fn()
const route = reactive({ query: {} as Record<string, unknown> })
const replace = jest.fn(async ({ query }: { query: Record<string, unknown> }) => { route.query = query })
let translate: (key: string) => string
const page = () => mountSfc(webFile('pages', 'settings', 'account.vue'), {
  globals: {
    useRoute: () => route,
    useRouter: () => ({ replace }),
    useI18n: () => ({ t: translate }),
    useAppToast: () => ({ success, error }),
    useHead: () => undefined,
    useAuth: () => ({ user }),
    useApi: () => ({ $api: { patch } }),
  },
  components: { ...uiStubs, Button: { template: '<button :disabled="disabled"><slot /></button>', props: ['disabled', 'type'] }, AccountTwoFactor: { template: '<div data-testid="account-two-factor-stub" />' }, AccountPasskeys: { template: '<div data-testid="account-passkeys-stub" />' }, AccountSessions: { template: '<div data-testid="account-sessions-stub" />' } },
})
const enText = en as unknown as { auth: { account: Record<string, string> } }
const zhText = zh as unknown as { auth: { account: Record<string, string> } }
function t(key: string, locale = enText): string {
  return key.split('.').reduce<unknown>((value, part) => (value as Record<string, unknown>)[part], locale) as string
}
async function setName(m: ReturnType<typeof page>, name: string) {
  const input = m.one('[id="displayName"]')
  if (!input) throw new Error('Missing display name input')
  ;(input.props.onInput as (event: unknown) => void)({ target: { value: name } })
  await nextTick()
}
async function submit(m: ReturnType<typeof page>, formId = 'profile-form') {
  const form = m.one(`[id="${formId}"]`)
  if (!form) throw new Error(`Missing ${formId}`)
  ;(form.props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined, stopPropagation: () => undefined })
  for (let i = 0; i < 10; i++) { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
}
beforeEach(() => {
  user.value = { id: 'user-1', email: 'ann@example.com', name: 'Ann' }
  patch.mockReset().mockResolvedValue({ name: 'Ann Lee' })
  success.mockReset()
  error.mockReset()
  translate = key => key
})

test('AC-1 page title, Profile and Change password headings are in order', () => {
  const m = page()
  expect(m.find('h1').map(node => m.textOf(node))).toEqual(['auth.account.pageTitle'])
  expect(m.find('h2').map(node => m.textOf(node))).toEqual(['auth.account.profileTitle', 'auth.account.title'])
  m.unmount()
})
test('AC-2 shows email as text and current name in the labelled input', () => {
  const m = page()
  expect(m.text()).toContain('ann@example.com')
  const label = m.find('label').find(node => node.props.for === 'displayName')
  expect(label ? m.textOf(label) : '').toBe('auth.account.displayName')
  expect(m.one('[id="displayName"]')?.props.value).toBe('Ann')
  m.unmount()
})
test('AC-3 submits a trimmed display name to PATCH /auth/me', async () => {
  const m = page(); await setName(m, '  Ann Lee  '); await submit(m)
  expect(patch).toHaveBeenCalledTimes(1)
  expect(patch).toHaveBeenCalledWith('/auth/me', { name: 'Ann Lee' })
  m.unmount()
})
test('AC-4 replaces the shared user name with the PATCH response', async () => {
  const m = page(); await setName(m, '  Ann Lee  '); await submit(m)
  expect(user.value?.name).toBe('Ann Lee')
  m.unmount()
})
test('AC-5 shows the profile success toast', async () => {
  const m = page(); await setName(m, '  Ann Lee  '); await submit(m)
  expect(success).toHaveBeenCalledWith('auth.account.profileUpdated')
  m.unmount()
})
test('AC-6 whitespace-only name shows the required validation message', async () => {
  const m = page(); await setName(m, '   '); await submit(m)
  expect(m.text()).toContain('auth.account.nameRequired')
  m.unmount()
})
test('AC-7 whitespace-only name is not sent to the API', async () => {
  const m = page(); await setName(m, '   '); await submit(m)
  expect(patch).not.toHaveBeenCalled()
  m.unmount()
})
test('AC-8 a 101-character name is not sent to the API', async () => {
  const m = page(); await setName(m, 'a'.repeat(101)); await submit(m)
  expect(patch).not.toHaveBeenCalled()
  m.unmount()
})
test('AC-9 Save is disabled when the trimmed name equals the current name', async () => {
  const m = page(); await setName(m, ' Ann ')
  const save = m.find('button').find(node => m.textOf(node) === 'auth.account.saveProfile')
  expect(save?.props.disabled).toBe(true)
  m.unmount()
})
test('AC-10 PATCH failure is toasted through extractApiError', async () => {
  const failure = Object.assign(new Error('HTTP 500'), { status: 500, data: { ret: 50000, message: 'server unavailable' } })
  patch.mockRejectedValue(failure)
  const m = page(); await setName(m, 'Ann Lee'); await submit(m)
  expect(error).toHaveBeenCalledWith('server unavailable')
  m.unmount()
})
test('AC-11 PATCH failure preserves the typed display name', async () => {
  patch.mockRejectedValue(new Error('failure'))
  const m = page(); await setName(m, 'Typed name'); await submit(m)
  expect(m.one('[id="displayName"]')?.props.value).toBe('Typed name')
  m.unmount()
})
test('AC-12 profile copy is rendered from the Chinese account translations', () => {
  translate = key => t(key, zhText)
  const m = page()
  for (const key of ['profileTitle', 'email', 'displayName', 'saveProfile']) expect(m.text()).toContain(zhText.auth.account[key])
  m.unmount()
})
