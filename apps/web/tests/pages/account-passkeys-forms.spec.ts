/**
 * account-passkeys US-012 — the add and remove forms of the Passkeys account section.
 *
 * The seams are the API (`useApi().$api`), the browser wrapper (`~/lib/passkey-browser`, the only
 * importer of @simplewebauthn/browser) and the browser's own user agent; the device label itself is
 * the real `~/lib/session-device` helper, so AC-1 proves the section uses it rather than a copy.
 */
import { jest, test, expect, beforeEach, afterEach } from '@jest/globals'
import { reactive } from 'vue'
import { uiStubs } from '../helpers/fleet-harness'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'

interface Passkey {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}

interface TwoFactorStatus {
  enabled: boolean
  available: boolean
  recoveryCodesRemaining: number
}

const PAGE_ORIGIN = 'https://koda.test'
const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const existing: Passkey = {
  id: 'pk-1',
  name: 'MacBook Touch ID',
  createdAt: '2025-01-02T03:04:05.000Z',
  lastUsedAt: '2025-02-03T04:05:06.000Z',
}
const created: Passkey = {
  id: 'pk-9',
  name: 'Work laptop',
  createdAt: '2025-03-04T05:06:07.000Z',
  lastUsedAt: null,
}
/** The WebAuthn creation options the options route answers; the identity matters (AC-2). */
const registrationOptions = { challenge: 'Y2hhbGxlbmdl', rp: { id: 'koda.test', name: 'Koda' }, user: { id: 'dXNlcg', name: 'ada@koda.test', displayName: 'Ada' } }
/** What the browser's registration prompt answers. */
const credentialAnswer = { id: 'Y3JlZA', rawId: 'Y3JlZA', type: 'public-key', response: { clientDataJSON: 'e30', attestationObject: 'e30' } }

const get = jest.fn<(...args: [string]) => Promise<unknown>>()
const post = jest.fn<(...args: [string, Record<string, unknown>]) => Promise<unknown>>()
const toastSuccess = jest.fn<(message: string) => void>()
const toastError = jest.fn<(message: string) => void>()
const t = jest.fn((key: string, _params?: Record<string, unknown>) => key)
const dateTime = jest.fn((iso: string | null | undefined) => `date:${iso ?? ''}`)
const pageOrigin = jest.fn<() => string>(() => PAGE_ORIGIN)
const passkeysSupported = jest.fn<() => boolean>(() => true)
const registerPasskey = jest.fn<(...args: [unknown]) => Promise<unknown>>()
const isPasskeyCancelled = jest.fn<(error: unknown) => boolean>(() => false)
const isPasskeyAlreadyRegistered = jest.fn<(error: unknown) => boolean>(() => false)

const cancelPasskeyPrompt = jest.fn()
const browser = () => ({ cancelPasskeyPrompt, pageOrigin, passkeysSupported, registerPasskey, isPasskeyCancelled, isPasskeyAlreadyRegistered })
const childGlobals = () => ({
  useApi: () => ({ $api: { get, post } }),
  useI18n: () => ({ t }),
  useAppToast: () => ({ success: toastSuccess, error: toastError }),
  useLocalDates: () => ({ dateTime }),
  useConfirm: () => ({ confirm: jest.fn() }),
})

const mountPasskeys = () => mountSfc(webFile('components', 'AccountPasskeys.vue'), {
  props: { active: true },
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

let listAnswer: Passkey[] = []
let availabilityAnswer: { available: boolean; origin: string | null } = { available: true, origin: PAGE_ORIGIN }
let twoFactorAnswer: TwoFactorStatus = { enabled: false, available: true, recoveryCodesRemaining: 0 }

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

beforeEach(() => {
  listAnswer = [existing]
  availabilityAnswer = { available: true, origin: PAGE_ORIGIN }
  twoFactorAnswer = { enabled: false, available: true, recoveryCodesRemaining: 0 }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: CHROME_UA } })
  get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/auth/passkeys') return listAnswer
    if (path === '/auth/passkeys/availability') return availabilityAnswer
    if (path === '/auth/2fa') return twoFactorAnswer
    throw new Error(`unexpected GET ${path}`)
  })
  post.mockReset().mockImplementation(async (path: string, body: Record<string, unknown>) => {
    if (path === '/auth/passkeys/options') return { challengeId: 'ch-1', options: registrationOptions }
    if (path === '/auth/passkeys') return { ...created, name: String(body.name ?? created.name) }
    if (path.endsWith('/remove')) return {}
    throw new Error(`unexpected POST ${path}`)
  })
  cancelPasskeyPrompt.mockClear()
  toastSuccess.mockClear()
  toastError.mockClear()
  t.mockClear()
  dateTime.mockClear()
  pageOrigin.mockReset().mockReturnValue(PAGE_ORIGIN)
  passkeysSupported.mockReset().mockReturnValue(true)
  registerPasskey.mockReset().mockResolvedValue(credentialAnswer)
  isPasskeyCancelled.mockReset().mockReturnValue(false)
  isPasskeyAlreadyRegistered.mockReset().mockReturnValue(false)
})

afterEach(() => {
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
  else Reflect.deleteProperty(globalThis, 'navigator')
})

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0))
}
function fire(node: { props: Record<string, unknown> } | undefined, event = 'onClick', value?: unknown): void {
  const handler = node?.props[event] as ((event: unknown) => void) | undefined
  if (!handler) throw new Error(`Missing ${event}`)
  handler(value)
}
function typeInto(m: ReturnType<typeof mountSfc>, id: string, value: string): void {
  const input = m.one(`[id="${id}"]`)
  if (!input) throw new Error(`Missing input ${id}`)
  fire(input, 'onInput', { target: { value } })
}
const submit = (node: { props: Record<string, unknown> } | undefined): void => {
  if (!node) throw new Error('Missing form')
  fire(node, 'onSubmit', { preventDefault: () => undefined, stopPropagation: () => undefined })
}
const bodiesFor = (path: string): Array<Record<string, unknown>> =>
  post.mock.calls.filter(([called]) => called === path).map(([, body]) => body)

/** Open the add form and fill it in, without submitting. */
async function openAddForm(m: ReturnType<typeof mountSfc>): Promise<void> {
  const add = m.one('[data-testid="account-passkey-add"]')
  if (!add) throw new Error('Missing the add button')
  fire(add)
  await settle()
}
async function fillAddForm(m: ReturnType<typeof mountSfc>, fields: { name?: string; password?: string; factor?: string }): Promise<void> {
  if (fields.name !== undefined) typeInto(m, 'account-passkey-name', fields.name)
  if (fields.password !== undefined) typeInto(m, 'account-passkey-password', fields.password)
  if (fields.factor !== undefined) typeInto(m, 'account-passkey-factor', fields.factor)
}
/** Open the remove form of the row at `row`, and fill its proof in. */
async function openRemoveForm(m: ReturnType<typeof mountSfc>, row = 0): Promise<void> {
  const buttons = m.find('[data-testid="account-passkey-remove"]')
  if (!buttons[row]) throw new Error(`Missing the remove button of row ${row}`)
  fire(buttons[row])
  await settle()
}

test('AC-1: the add form name starts as the device label sessionDeviceLabel gives for the browser user agent', async () => {
  const m = mountPasskeys(); await settle()
  await openAddForm(m)

  const name = m.one('[id="account-passkey-name"]')
  expect(name).toBeDefined()
  expect(t).toHaveBeenCalledWith('auth.account.sessions.device', { browser: 'Chrome', os: 'Mac OS' })
  expect(name?.props.value).toBe('auth.account.sessions.device')
  m.unmount()
})

test('AC-2: submitting the add form opens the browser prompt with the options the options route answered', async () => {
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(bodiesFor('/auth/passkeys/options')).toEqual([{ password: 'Current123!' }])
  expect(registerPasskey).toHaveBeenCalledTimes(1)
  expect(registerPasskey.mock.calls[0]?.[0]).toBe(registrationOptions)
  m.unmount()
})

test('AC-3: after the browser prompt answered, the add form posts that answer with the entered name', async () => {
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(bodiesFor('/auth/passkeys')).toEqual([{ challengeId: 'ch-1', name: 'Work laptop', credential: credentialAnswer }])
  // The proof was spent at the options call; the store call must not carry it again.
  const storeBody = bodiesFor('/auth/passkeys')[0] ?? {}
  expect(storeBody).not.toHaveProperty('password')
  expect(storeBody).not.toHaveProperty('2fa')
  expect(storeBody).not.toHaveProperty('recoveryCode')
  m.unmount()
})

test('AC-3: the stored name is trimmed', async () => {
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: '  Work laptop  ', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(bodiesFor('/auth/passkeys')).toEqual([{ challengeId: 'ch-1', name: 'Work laptop', credential: credentialAnswer }])
  m.unmount()
})

test('AC-4: after /auth/passkeys stored the passkey, the section lists it', async () => {
  const m = mountPasskeys(); await settle()
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(1)
  await openAddForm(m)
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  const rows = m.find('[data-testid="account-passkey-row"]')
  expect(rows).toHaveLength(2)
  expect(m.textOf(rows[1])).toContain('Work laptop')
  expect(m.one('[data-testid="account-passkey-add-form"]')).toBeUndefined()
  expect(toastSuccess).toHaveBeenCalledWith('auth.account.passkeys.added')
  m.unmount()
})

test('AC-5: with 2FA on, the add form sends the entered code as 2fa', async () => {
  twoFactorAnswer = { enabled: true, available: true, recoveryCodesRemaining: 5 }
  const m = mountPasskeys(); await settle()
  await openAddForm(m)

  expect(m.one('[id="account-passkey-factor"]')).toBeDefined()
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!', factor: '123456' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(bodiesFor('/auth/passkeys/options')).toEqual([{ password: 'Current123!', '2fa': '123456' }])
  m.unmount()
})

test('AC-6: with 2FA on and the recovery toggle set, the add form sends the entered code as recoveryCode', async () => {
  twoFactorAnswer = { enabled: true, available: true, recoveryCodesRemaining: 5 }
  const m = mountPasskeys(); await settle()
  await openAddForm(m)

  fire(m.one('[data-testid="account-passkey-recovery-toggle"]'), 'onChange', { target: { checked: true } })
  await settle()
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!', factor: 'ABCDE-FGHIJ' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(bodiesFor('/auth/passkeys/options')).toEqual([{ password: 'Current123!', recoveryCode: 'ABCDE-FGHIJ' }])
  m.unmount()
})

test('with 2FA off, the add form shows no code field and sends only the password', async () => {
  const m = mountPasskeys(); await settle()
  await openAddForm(m)

  expect(m.one('[id="account-passkey-factor"]')).toBeUndefined()
  expect(m.one('[data-testid="account-passkey-recovery-toggle"]')).toBeUndefined()
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(bodiesFor('/auth/passkeys/options')).toEqual([{ password: 'Current123!' }])
  m.unmount()
})

test('AC-7: when the browser reports this device already has a passkey, the section shows auth.passkeys.alreadyOnDevice', async () => {
  registerPasskey.mockRejectedValue(new Error('previous registration'))
  isPasskeyAlreadyRegistered.mockReturnValue(true)
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(m.text()).toContain('auth.passkeys.alreadyOnDevice')
  expect(toastError).toHaveBeenCalledWith('auth.passkeys.alreadyOnDevice')
  expect(bodiesFor('/auth/passkeys')).toEqual([])
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(1)
  m.unmount()
})

test('AC-8: when the person cancels the browser prompt, the add form stays open', async () => {
  registerPasskey.mockRejectedValue(new Error('the person cancelled'))
  isPasskeyCancelled.mockReturnValue(true)
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(m.one('[data-testid="account-passkey-add-form"]')).toBeDefined()
  expect(m.one('[id="account-passkey-name"]')?.props.value).toBe('Work laptop')
  expect(bodiesFor('/auth/passkeys')).toEqual([])
  m.unmount()
})

test('AC-9: when the person cancels the browser prompt, no error toast appears', async () => {
  registerPasskey.mockRejectedValue(new Error('the person cancelled'))
  isPasskeyCancelled.mockReturnValue(true)
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: 'Work laptop', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(toastError).not.toHaveBeenCalled()
  expect(m.one('[data-testid="account-passkey-add-error"]')).toBeUndefined()
  expect(m.text()).not.toContain('the person cancelled')
  m.unmount()
})

test('the name must not be blank after trimming, and a blank one sends nothing', async () => {
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: '   ', password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(m.text()).toContain('auth.account.passkeys.nameRequired')
  expect(post).not.toHaveBeenCalled()
  expect(registerPasskey).not.toHaveBeenCalled()
  m.unmount()
})

test('the name may not exceed 100 characters, and a longer one sends nothing', async () => {
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: 'a'.repeat(101), password: 'Current123!' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(m.text()).toContain('auth.account.passkeys.nameTooLong')
  expect(post).not.toHaveBeenCalled()
  m.unmount()
})

test('an API refusal of the options call shows the API message and keeps the list', async () => {
  post.mockImplementation(async (path: string) => {
    if (path === '/auth/passkeys/options') throw new Error('That password is not correct')
    throw new Error(`unexpected POST ${path}`)
  })
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { name: 'Work laptop', password: 'wrong' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()

  expect(m.text()).toContain('That password is not correct')
  expect(toastError).toHaveBeenCalledWith('That password is not correct')
  expect(registerPasskey).not.toHaveBeenCalled()
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(1)
  m.unmount()
})

test('AC-10: submitting the remove form posts the password to /auth/passkeys/<id>/remove', async () => {
  const m = mountPasskeys(); await settle()
  await openRemoveForm(m)
  typeInto(m, 'account-passkey-remove-password', 'Current123!')
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()

  expect(post).toHaveBeenCalledWith('/auth/passkeys/pk-1/remove', { password: 'Current123!' })
  m.unmount()
})

test('AC-11: with 2FA on, the remove form sends the entered code as 2fa', async () => {
  twoFactorAnswer = { enabled: true, available: true, recoveryCodesRemaining: 5 }
  const m = mountPasskeys(); await settle()
  await openRemoveForm(m)

  expect(m.one('[id="account-passkey-remove-factor"]')).toBeDefined()
  typeInto(m, 'account-passkey-remove-password', 'Current123!')
  typeInto(m, 'account-passkey-remove-factor', '654321')
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()

  expect(post).toHaveBeenCalledWith('/auth/passkeys/pk-1/remove', { password: 'Current123!', '2fa': '654321' })
  m.unmount()
})

test('with 2FA on and the recovery toggle set, the remove form sends the entered code as recoveryCode', async () => {
  twoFactorAnswer = { enabled: true, available: true, recoveryCodesRemaining: 5 }
  const m = mountPasskeys(); await settle()
  await openRemoveForm(m)

  fire(m.one('[data-testid="account-passkey-remove-recovery-toggle"]'), 'onChange', { target: { checked: true } })
  await settle()
  typeInto(m, 'account-passkey-remove-password', 'Current123!')
  typeInto(m, 'account-passkey-remove-factor', 'ABCDE-FGHIJ')
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()

  expect(post).toHaveBeenCalledWith('/auth/passkeys/pk-1/remove', { password: 'Current123!', recoveryCode: 'ABCDE-FGHIJ' })
  m.unmount()
})

test('AC-12: after a removal, the section no longer lists that passkey', async () => {
  listAnswer = [existing, created]
  const m = mountPasskeys(); await settle()
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(2)

  await openRemoveForm(m)
  typeInto(m, 'account-passkey-remove-password', 'Current123!')
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()

  const rows = m.find('[data-testid="account-passkey-row"]')
  expect(rows).toHaveLength(1)
  expect(m.text()).not.toContain('MacBook Touch ID')
  expect(m.textOf(rows[0])).toContain('Work laptop')
  expect(toastSuccess).toHaveBeenCalledWith('auth.account.passkeys.removed')
  m.unmount()
})

test('a removal cannot be cancelled once sent and the row disappears only on success', async () => {
  const write = deferred()
  post.mockReturnValueOnce(write.promise)
  const m = mountPasskeys(); await settle()
  await openRemoveForm(m)
  typeInto(m, 'account-passkey-remove-password', 'pw')
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()
  expect(bodiesFor('/auth/passkeys/pk-1/remove')).toHaveLength(1)
  expect(m.one('[data-testid="account-passkey-remove-cancel"]')?.props.disabled).toBe(true)
  expect(m.text()).toContain(existing.name)
  write.resolve({}); await settle()
  expect(m.text()).not.toContain(existing.name)
  expect(m.one('[data-testid="account-passkeys-empty"]')).toBeDefined()
  m.unmount()
})

test('AC-13: when the API refuses a removal, the section shows the API message and keeps the passkey listed', async () => {
  post.mockRejectedValue(new Error('Passkey not found'))
  const m = mountPasskeys(); await settle()
  await openRemoveForm(m)
  typeInto(m, 'account-passkey-remove-password', 'Current123!')
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()

  expect(m.text()).toContain('Passkey not found')
  expect(toastError).toHaveBeenCalledWith('Passkey not found')
  const rows = m.find('[data-testid="account-passkey-row"]')
  expect(rows).toHaveLength(1)
  expect(m.textOf(rows[0])).toContain('MacBook Touch ID')
  m.unmount()
})

test('AC-14: when the API answers available false, a listed passkey still has its Remove button', async () => {
  availabilityAnswer = { available: false, origin: null }
  listAnswer = [existing, created]
  const m = mountPasskeys(); await settle()

  expect(m.one('[data-testid="account-passkey-add"]')).toBeUndefined()
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(2)
  expect(m.find('[data-testid="account-passkey-remove"]')).toHaveLength(2)
  m.unmount()
})

test('an unsupported browser still offers removal', async () => {
  passkeysSupported.mockReturnValue(false)
  const m = mountPasskeys(); await settle()

  expect(m.one('[data-testid="account-passkey-add"]')).toBeUndefined()
  expect(m.find('[data-testid="account-passkey-remove"]')).toHaveLength(1)
  m.unmount()
})

function deferred() {
  let resolve!: (answer: unknown) => void
  const promise = new Promise<unknown>(done => { resolve = done })
  return { promise, resolve }
}

test.each(['cancel', 'unmount'])('%s during options prevents a late registration prompt', async action => {
  const options = deferred()
  post.mockReturnValueOnce(options.promise)
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { password: 'pw' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()
  expect(post).toHaveBeenCalledTimes(1)
  if (action === 'cancel') {
    fire(m.one('[data-testid="account-passkey-add-cancel"]')); await settle()
    await openAddForm(m)
  } else m.unmount()
  options.resolve({ challengeId: 'late', options: registrationOptions }); await settle()
  expect(registerPasskey).not.toHaveBeenCalled()
  expect(post).toHaveBeenCalledTimes(1)
  if (action === 'cancel') {
    expect(m.one('[data-testid="account-passkey-add-form"]')).toBeDefined()
    m.unmount()
  }
})

test.each(['cancel', 'deactivate'])('%s aborts the registration prompt and ignores a late successful credential', async action => {
  const prompt = deferred()
  registerPasskey.mockReturnValueOnce(prompt.promise)
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { password: 'pw' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()
  expect(registerPasskey).toHaveBeenCalledTimes(1)
  if (action === 'cancel') fire(m.one('[data-testid="account-passkey-add-cancel"]'))
  else m.setProps({ active: false })
  await settle()
  expect(cancelPasskeyPrompt).toHaveBeenCalledTimes(1)
  prompt.resolve(credentialAnswer); await settle()
  expect(bodiesFor('/auth/passkeys')).toEqual([])
  m.unmount()
})

test('a registration already sent for storage cannot be cancelled', async () => {
  const write = deferred()
  post.mockResolvedValueOnce({ challengeId: 'ch', options: registrationOptions }).mockReturnValueOnce(write.promise)
  const m = mountPasskeys(); await settle()
  await openAddForm(m)
  await fillAddForm(m, { password: 'pw' })
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()
  expect(bodiesFor('/auth/passkeys')).toHaveLength(1)
  expect(m.one('[data-testid="account-passkey-add-cancel"]')?.props.disabled).toBe(true)
  write.resolve(created); await settle()
  expect(m.text()).toContain(created.name)
  m.unmount()
})

test.each([true, false])('reactivation waits for a fresh 2FA read (now enabled=%s)', async enabled => {
  const m = mountPasskeys(); await settle()
  const stale = deferred()
  const current = deferred()
  get.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise)
  await openAddForm(m)
  await fillAddForm(m, { password: 'pw' })
  m.setProps({ active: false }); await settle()
  m.setProps({ active: true }); await settle()
  stale.resolve({ enabled: !enabled }); await settle()
  expect(m.one('[data-testid="account-passkey-add-submit"]')?.props.disabled).toBe(true)
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()
  expect(post).not.toHaveBeenCalled()
  current.resolve({ enabled }); await settle()
  expect(!!m.one('[id="account-passkey-factor"]')).toBe(enabled)
  if (enabled) typeInto(m, 'account-passkey-factor', '123456')
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()
  expect(bodiesFor('/auth/passkeys/options')).toEqual([enabled ? { password: 'pw', '2fa': '123456' } : { password: 'pw' }])
  m.unmount()
})

test('stale success cannot unblock a failed status refresh; retry must succeed', async () => {
  const m = mountPasskeys(); await settle()
  const stale = deferred()
  const retry = deferred()
  get.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(retry.promise)
  await openRemoveForm(m)
  m.setProps({ active: false }); await settle()
  m.setProps({ active: true }); await settle()
  stale.resolve({ enabled: false }); await settle()
  typeInto(m, 'account-passkey-remove-password', 'pw')
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()
  expect(post).not.toHaveBeenCalled()
  fire(m.one('[data-testid="account-passkey-2fa-retry"]')); await settle()
  expect(m.one('[data-testid="account-passkey-remove-submit"]')?.props.disabled).toBe(true)
  retry.resolve({ enabled: false }); await settle()
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()
  expect(post).toHaveBeenCalledTimes(1)
  m.unmount()
})

async function mountAccountWithRecoveryCode() {
  twoFactorAnswer = { enabled: true, available: true, recoveryCodesRemaining: 1 }
  const route = reactive({ query: { section: 'passkeys' } })
  const globals = {
    ...childGlobals(),
    useI18n: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        key === 'auth.twoFactor.codesRemaining' ? `Codes remaining: ${params?.count}` : t(key, params),
    }),
  }
  const m = mountSfc(webFile('pages', 'settings', 'account.vue'), {
    globals: { ...globals, useRoute: () => route, useRouter: () => ({}), useHead: jest.fn(), useAuth: () => ({ user: { value: null } }) },
    components: {
      ...uiStubs, Button: { template: '<button><slot /></button>' }, AccountSessions: { template: '<div />' },
      AccountTwoFactor: loadSfc(webFile('components', 'AccountTwoFactor.vue'), globals),
      AccountPasskeys: loadSfc(webFile('components', 'AccountPasskeys.vue'), globals, { '~/lib/passkey-browser': browser(), '~/lib/local-dates': { useLocalDates: () => ({ dateTime }) } }),
    },
    alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ changePassword: jest.fn() }), isCurrentPasswordWrong: () => false } },
  })
  await settle()
  expect(m.text()).toContain('Codes remaining: 1')
  return { m, route }
}

test.each(['accepted', 'refused'])('returning to 2FA shows the code spent on removal (%s)', async result => {
  const { m, route } = await mountAccountWithRecoveryCode()
  await openRemoveForm(m)
  fire(m.one('[data-testid="account-passkey-remove-recovery-toggle"]'), 'onChange', { target: { checked: true } })
  typeInto(m, 'account-passkey-remove-password', 'pw')
  typeInto(m, 'account-passkey-remove-factor', 'ABCDE-FGHIJ')
  post.mockImplementationOnce(async () => {
    twoFactorAnswer = { ...twoFactorAnswer, recoveryCodesRemaining: 0 }
    if (result === 'refused') throw new Error('Passkey not found')
    return {}
  })
  submit(m.one('[data-testid="account-passkey-remove-form"]')); await settle()
  expect(bodiesFor('/auth/passkeys/pk-1/remove')).toEqual([{ password: 'pw', recoveryCode: 'ABCDE-FGHIJ' }])
  expect(m.find('[data-testid="account-passkey-row"]')).toHaveLength(result === 'refused' ? 1 : 0)
  route.query.section = 'two-factor'; await settle()
  expect(m.text()).toContain('Codes remaining: 0')
  m.unmount()
})

test('returning to 2FA shows a spent recovery code even when the registration prompt was cancelled', async () => {
  const { m, route } = await mountAccountWithRecoveryCode()
  await openAddForm(m)
  fire(m.one('[data-testid="account-passkey-recovery-toggle"]'), 'onChange', { target: { checked: true } })
  await fillAddForm(m, { password: 'pw', factor: 'ABCDE-FGHIJ' })
  post.mockImplementationOnce(async () => {
    twoFactorAnswer = { ...twoFactorAnswer, recoveryCodesRemaining: 0 }
    return { challengeId: 'ch', options: registrationOptions }
  })
  registerPasskey.mockRejectedValueOnce(new Error('cancelled'))
  isPasskeyCancelled.mockReturnValueOnce(true)
  submit(m.one('[data-testid="account-passkey-add-form"]')); await settle()
  expect(bodiesFor('/auth/passkeys/options')).toEqual([{ password: 'pw', recoveryCode: 'ABCDE-FGHIJ' }])
  route.query.section = 'two-factor'; await settle()
  expect(m.text()).toContain('Codes remaining: 0')
  m.unmount()
})
