/**
 * account-passkeys US-009 — the login page with the real PasskeySignIn mounted; the browser wrapper,
 * the API and useAuth are the seams that are mocked.
 */
import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import en from '../../i18n/locales/en.json'

const alertText = (m: ReturnType<typeof mountSfc>): string => {
  const node = m.one('[data-testid="login-error"]')
  return node ? m.textOf(node) : '<missing>'
}
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve() }
const translate = (key: string): string =>
  key.split('.').reduce((value: unknown, part) => (value as Record<string, unknown>)[part], en as unknown) as string

interface Setup {
  availability?: { available: boolean; origin: string } | Error
  supported?: boolean
  prompt?: () => Promise<unknown>
  signIn?: () => Promise<void>
  redirect?: string
}

async function mountLogin(setup: Setup = {}) {
  const get = jest.fn(async () => {
    const a = setup.availability ?? { available: true, origin: 'https://koda.test' }
    if (a instanceof Error) throw a
    return a
  })
  const post = jest.fn(async () => ({ challengeId: 'ch-1', options: { challenge: 'abc' } }))
  const signInPasskey = jest.fn(setup.prompt ?? (async () => ({ id: 'cred' })))
  const signInWithPasskey = jest.fn(setup.signIn ?? (async () => undefined))
  const navigateTo = jest.fn()
  const success = jest.fn()
  const error = jest.fn()
  const cancelled = (e: unknown) => (e as { name?: string })?.name === 'NotAllowedError'
  const globals = {
    useI18n: () => ({ t: translate }),
    useApi: () => ({ $api: { get, post } }),
    useAuth: () => ({ login: jest.fn(), signInWithPasskey }),
    useRegistrationStatus: () => ({ open: false, load: jest.fn() }),
    useAppToast: () => ({ success, error }),
    useRoute: () => ({ query: { redirect: setup.redirect ?? '/demo/fleet' } }),
    useHead: jest.fn(),
    navigateTo,
  }
  const alias = {
    'vee-validate': { useForm: () => ({ handleSubmit: (fn: () => unknown) => () => fn(), setFieldValue: jest.fn() }) },
    '~/lib/zod-vee-adapter': { toTypedSchema: (schema: unknown) => schema },
    '~/lib/passkey-browser': {
      signInPasskey,
      passkeyAutofillSupported: async () => false,
      cancelPasskeyPrompt: jest.fn(),
      passkeysSupported: () => setup.supported !== false,
      pageOrigin: () => 'https://koda.test',
      isPasskeyCancelled: cancelled,
    },
  }
  const mounted = mountSfc(webFile('pages', 'login.vue'), {
    globals,
    alias,
    components: {
      PasskeySignIn: loadSfc(webFile('components', 'PasskeySignIn.vue'), globals, alias),
      FormField: { template: '<div><slot :componentField="{}" /></div>' },
      FormItem: { template: '<div><slot /></div>' },
      FormLabel: { template: '<label><slot /></label>' },
      FormControl: { template: '<div><slot /></div>' },
      FormMessage: { template: '<div />' },
      Input: { template: '<input />' },
      Button: { template: '<button><slot /></button>' },
      NuxtLink: { template: '<a><slot /></a>' },
    },
  })
  await flush()
  const button = () => mounted.one('[data-testid="passkey-sign-in"]')
  const press = async () => {
    (button()?.props.onClick as () => unknown)()
    await flush()
  }
  return { mounted, button, press, post, signInPasskey, signInWithPasskey, navigateTo, success, error }
}

describe('login page passkey button', () => {
  afterEach(() => jest.restoreAllMocks())

  test('AC-6: shows the button when available, same origin and WebAuthn supported', async () => {
    const { button } = await mountLogin()
    expect(button()).toBeDefined()
  })

  test('AC-7: no button when available is false', async () => {
    const { button } = await mountLogin({ availability: { available: false, origin: 'https://koda.test' } })
    expect(button()).toBeUndefined()
  })

  test('AC-8: no button when origin differs from the page origin', async () => {
    const { button } = await mountLogin({ availability: { available: true, origin: 'https://other.test' } })
    expect(button()).toBeUndefined()
  })

  test('AC-9: no button when the browser does not support WebAuthn', async () => {
    const { button } = await mountLogin({ supported: false })
    expect(button()).toBeUndefined()
  })

  test('AC-10: no button when the availability call fails', async () => {
    const { button } = await mountLogin({ availability: new Error('boom') })
    expect(button()).toBeUndefined()
  })

  test('AC-11: pressing it opens the prompt with the options the API answered', async () => {
    const { press, post, signInPasskey, signInWithPasskey } = await mountLogin()
    await press()
    expect(post).toHaveBeenCalledWith('/auth/login/passkey/options')
    expect(signInPasskey).toHaveBeenCalledWith({ challenge: 'abc' })
    expect(signInWithPasskey).toHaveBeenCalledWith({ challengeId: 'ch-1', credential: { id: 'cred' } })
  })

  test('AC-12: after success the page navigates to the safe redirect path', async () => {
    const { press, navigateTo, success } = await mountLogin({ redirect: '/demo/fleet' })
    await press()
    expect(success).toHaveBeenCalledWith('toast.loggedIn'.split('.').reduce((v: unknown, p) => (v as Record<string, unknown>)[p], en as unknown))
    expect(navigateTo).toHaveBeenCalledWith('/demo/fleet')
  })

  test('AC-12 boundary: an unsafe redirect falls back to the default', async () => {
    const { press, navigateTo } = await mountLogin({ redirect: 'https://evil.test/' })
    await press()
    expect(navigateTo).toHaveBeenCalledWith('/')
  })

  test('AC-13: cancelling the prompt shows no error', async () => {
    const { press, mounted, error, navigateTo } = await mountLogin({
      prompt: async () => { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }) },
    })
    await press()
    expect(mounted.one('[data-testid="login-error"]')).toBeDefined()
    expect(alertText(mounted)).toBe('')
    expect(error).not.toHaveBeenCalled()
    expect(navigateTo).not.toHaveBeenCalled()
  })

  test('AC-14: a refused answer shows auth.passkeys.failed in the alert', async () => {
    const { press, mounted } = await mountLogin({
      signIn: async () => { throw Object.assign(new Error('raw library detail'), { statusCode: 401 }) },
    })
    await press()
    const alert = alertText(mounted)
    expect(alert).toBe('That passkey did not work. Try again or use your password.')
    expect(alert).not.toContain('raw library detail')
  })

  test('AC-15: the email input autocomplete is "username webauthn"', async () => {
    const { mounted } = await mountLogin()
    const email = mounted.find('input').find((n) => n.props.id === 'login-email')
    expect(email?.props.autocomplete).toBe('username webauthn')
  })
})
