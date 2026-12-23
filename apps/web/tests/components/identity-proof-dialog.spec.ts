/** The reusable proof of identity asked for before a sensitive change. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'

const get = jest.fn<(path: string) => Promise<unknown>>()
const post = jest.fn<(path: string) => Promise<unknown>>()
const signInPasskey = jest.fn<(options: unknown) => Promise<unknown>>()
const cancelPasskeyPrompt = jest.fn()
const onConfirm = jest.fn()
const onClose = jest.fn()
const text = { title: 'Do it?', body: 'It is risky.', confirmLabel: 'Do it' }
const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)) }

interface Account { passkeys?: unknown[]; twoFactor?: boolean; origin?: string; supported?: boolean }
async function open(account: Account = {}, error = '', saving = false): Promise<Mounted> {
  get.mockImplementation(async (path) => {
    if (path === '/auth/passkeys') return account.passkeys ?? []
    if (path === '/auth/2fa') return { enabled: account.twoFactor === true }
    return { available: true, origin: account.origin ?? 'https://koda.test' }
  })
  const mounted = mountSfc(webFile('components', 'IdentityProofDialog.vue'), {
    props: { ...text, saving, error, onConfirm, onClose },
    globals: { useI18n: () => ({ t: (key: string) => key }), useApi: () => ({ $api: { get, post } }) },
    components: uiStubs,
    alias: {
      '~/lib/passkey-browser': {
        signInPasskey, cancelPasskeyPrompt,
        isPasskeyCancelled: (err: unknown) => (err as Error).name === 'NotAllowedError',
        pageOrigin: () => 'https://koda.test',
        passkeysSupported: () => account.supported !== false,
      },
    },
  })
  await settle()
  return mounted
}
const node = (mounted: Mounted, id: string) => mounted.find('input').find(n => n.props['data-testid'] === id)
const offered = (mounted: Mounted) => mounted.find('input').filter(n => n.props.type === 'radio').map(n => n.props.value)
async function type(mounted: Mounted, value: string): Promise<void> {
  (node(mounted, 'identity-proof-value')?.props.onInput as (e: unknown) => void)({ target: { value } })
  await settle()
}
async function choose(mounted: Mounted, method: string): Promise<void> {
  (node(mounted, `identity-proof-${method}`)?.props.onChange as () => void)()
  await settle()
}
async function submit(mounted: Mounted): Promise<void> {
  (mounted.find('form')[0].props.onSubmit as (e: unknown) => void)({ preventDefault: () => undefined })
  await settle()
}

beforeEach(() => {
  jest.clearAllMocks()
  post.mockReset().mockResolvedValue({ challengeId: 'ch', options: { challenge: 'c' } })
  signInPasskey.mockReset().mockResolvedValue({ id: 'cred' })
})

describe('the proof dialog', () => {
  test("shows the caller's own words and the reason of a refusal", async () => {
    const mounted = mountSfc(webFile('components', 'IdentityProofDialog.vue'), {
      props: { ...text, saving: false, error: 'wrong code' },
      globals: { useI18n: () => ({ t: (key: string) => key }), useApi: () => ({ $api: { get: async () => ({}), post } }) },
      components: uiStubs,
      alias: { '~/lib/passkey-browser': { passkeysSupported: () => false, cancelPasskeyPrompt } },
    })
    await settle()
    for (const words of [...Object.values(text), 'wrong code']) expect(mounted.text()).toContain(words)
  })

  test('the reason of a refusal goes away when another method is chosen', async () => {
    const mounted = await open({ twoFactor: true }, 'wrong code')
    expect(mounted.text()).toContain('wrong code')
    await choose(mounted, 'password')
    expect(mounted.text()).not.toContain('wrong code')
  })

  test('the field keeps its focus while saving: read-only, not disabled', async () => {
    const field = node(await open({}, '', true), 'identity-proof-value')
    expect(field?.props.readonly).toBe(true)
    expect(field?.props.disabled).toBeUndefined()
  })

  test('offers only the password to an account with nothing else', async () => {
    expect(offered(await open())).toEqual(['password'])
  })

  test('offers everything the account has, the passkey first', async () => {
    expect(offered(await open({ passkeys: [{}], twoFactor: true }))).toEqual(['passkey', 'code', 'recovery', 'password'])
  })

  test.each([{ origin: 'https://other.test' }, { supported: false }])('leaves the passkey out where it cannot work (%j)', async (where) => {
    expect(offered(await open({ passkeys: [{}], ...where }))).toEqual(['password'])
  })

  test('still offers the password when the reads fail', async () => {
    const mounted = mountSfc(webFile('components', 'IdentityProofDialog.vue'), {
      props: { ...text, saving: false, error: '' },
      globals: { useI18n: () => ({ t: (key: string) => key }), useApi: () => ({ $api: { get: async () => { throw new Error('down') }, post } }) },
      components: uiStubs,
      alias: { '~/lib/passkey-browser': { passkeysSupported: () => true, pageOrigin: () => '', cancelPasskeyPrompt } },
    })
    await settle()
    expect(offered(mounted)).toEqual(['password'])
  })

  test.each([['password', ' pw ', { password: ' pw ' }], ['code', ' 123456 ', { '2fa': '123456' }], ['recovery', 'ABCDE-FGHIJ', { recoveryCode: 'ABCDE-FGHIJ' }]])(
    'sends only the chosen proof (%s)', async (method, typed, proof) => {
      const mounted = await open({ passkeys: [{}], twoFactor: true })
      await choose(mounted, method)
      await type(mounted, typed)
      await submit(mounted)
      expect(onConfirm).toHaveBeenCalledTimes(1)
      expect(onConfirm).toHaveBeenCalledWith(proof)
    })

  test('an empty value is not sent', async () => {
    const mounted = await open()
    await submit(mounted)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(mounted.text()).toContain('identityProof.required')
  })

  test('switching the method drops what was typed', async () => {
    const mounted = await open({ twoFactor: true })
    await choose(mounted, 'password')
    await type(mounted, 'secret')
    await choose(mounted, 'code')
    expect(node(mounted, 'identity-proof-value')?.props.value).toBe('')
  })

  test('a passkey is asked for with a step-up challenge', async () => {
    const mounted = await open({ passkeys: [{}] })
    await submit(mounted)
    expect(post).toHaveBeenCalledWith('/auth/passkeys/step-up/options')
    expect(signInPasskey).toHaveBeenCalledWith({ challenge: 'c' })
    expect(onConfirm).toHaveBeenCalledWith({ passkey: { challengeId: 'ch', credential: { id: 'cred' } } })
  })

  test('a cancelled passkey prompt sends nothing and shows no error', async () => {
    signInPasskey.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    const mounted = await open({ passkeys: [{}] })
    await submit(mounted)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(mounted.text()).not.toContain('no')
  })

  test('closing during the passkey prompt cancels it, and a late answer sends nothing', async () => {
    let answer!: (value: unknown) => void
    signInPasskey.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const mounted = await open({ passkeys: [{}] })
    await submit(mounted)
    mounted.unmount()
    expect(cancelPasskeyPrompt).toHaveBeenCalled()
    answer({ id: 'cred' })
    await settle()
    expect(onConfirm).not.toHaveBeenCalled()
  })
})
