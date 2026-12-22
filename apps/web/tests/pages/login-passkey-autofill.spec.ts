/**
 * account-passkeys US-010 — passkey autofill on the login page: the real page with the real
 * PasskeySignIn. The browser wrapper and API are mocked. Session-lock tests use real useAuth
 * instances with shared state and a deferred BFF response.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import { computed } from 'vue'
import { nuxtUseState } from '../helpers/nuxt-use-state'
import { useAuth } from '../../composables/useAuth'
import en from '../../i18n/locales/en.json'

const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const translate = (key: string): string =>
  key.split('.').reduce((value: unknown, part) => (value as Record<string, unknown>)[part], en as unknown) as string
const MIN4 = 4 * 60 * 1000

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const cancelErr = () => Object.assign(new Error('x'), { name: 'NotAllowedError' })

interface Setup {
  fetch?: () => Promise<unknown>
  autofill?: boolean
  postImpl?: (n: number) => Promise<unknown>
  prompt?: (autofill: boolean, n: number) => Promise<unknown>
  signIn?: () => Promise<void>
  login?: () => Promise<unknown>
}

let useState: ReturnType<typeof nuxtUseState>

async function mountLogin(setup: Setup = {}) {
  let postCount = 0
  const get = jest.fn(async () => ({ available: true, origin: 'https://koda.test' }))
  const post = jest.fn(async () => {
    const n = ++postCount
    return setup.postImpl ? setup.postImpl(n) : { challengeId: `ch-${n}`, options: { challenge: `c${n}` } }
  })
  let promptCount = 0
  const signInPasskey = jest.fn(async (_o: unknown, autofill?: boolean) => {
    const n = ++promptCount
    return setup.prompt ? setup.prompt(autofill === true, n) : new Promise(() => undefined)
  })
  const cancelPasskeyPrompt = jest.fn()
  const signInWithPasskey = jest.fn(setup.signIn ?? (async () => undefined))
  const login = jest.fn(setup.login ?? (async () => ({ status: 'ok' })))
  const navigateTo = jest.fn()
  if (setup.fetch) Object.assign(globalThis, { computed, $fetch: setup.fetch, useState })
  const globals = {
    useI18n: () => ({ t: translate }),
    useApi: () => ({ $api: { get, post } }),
    useAuth: setup.fetch ? useAuth : () => ({ login, signInWithPasskey }),
    useRegistrationStatus: () => ({ open: false, load: jest.fn() }),
    useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
    useRoute: () => ({ query: { redirect: '/demo/fleet' } }),
    useHead: jest.fn(),
    navigateTo,
  }
  const alias = {
    'vee-validate': { useForm: () => ({ handleSubmit: (fn: (v: unknown) => unknown) => () => fn({ email: 'a@b.c', password: 'pw' }), setFieldValue: jest.fn() }) },
    '~/lib/zod-vee-adapter': { toTypedSchema: (schema: unknown) => schema },
    '~/lib/passkey-browser': {
      signInPasskey,
      cancelPasskeyPrompt,
      passkeyAutofillSupported: async () => setup.autofill !== false,
      passkeysSupported: () => true,
      pageOrigin: () => 'https://koda.test',
      isPasskeyCancelled: (e: unknown) => (e as { name?: string })?.name === 'NotAllowedError',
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
  const alertText = (): string => {
    const node = mounted.one('[data-testid="login-error"]')
    return node ? mounted.textOf(node) : '<missing>'
  }
  const press = async () => {
    (mounted.one('[data-testid="passkey-sign-in"]')?.props.onClick as () => unknown)()
    await flush()
  }
  const submit = async () => {
    const form = mounted.find('form')[0]
    ;(form.props.onSubmit as (e: unknown) => unknown)({ preventDefault: () => undefined })
    await flush()
  }
  const advance = async (ms: number) => { jest.advanceTimersByTime(ms); await flush() }
  return { mounted, post, signInPasskey, cancelPasskeyPrompt, signInWithPasskey, login, navigateTo, alertText, press, submit, advance }
}

describe('login page passkey autofill', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    useState = nuxtUseState()
  })
  const originals = Object.getOwnPropertyDescriptors(globalThis)
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
    for (const key of ['computed', '$fetch', 'useState']) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key])
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  test('AC-1: mounting starts one autofill prompt', async () => {
    const { signInPasskey, post } = await mountLogin()
    expect(post).toHaveBeenCalledTimes(1)
    expect(signInPasskey).toHaveBeenCalledTimes(1)
    expect(signInPasskey).toHaveBeenCalledWith({ challenge: 'c1' }, true)
  })

  test('AC-2: without autofill support no sign-in options are requested', async () => {
    const { post, advance } = await mountLogin({ autofill: false })
    await advance(MIN4 * 2)
    expect(post).not.toHaveBeenCalled()
  })

  test('AC-3: an accepted autofill answer navigates to the safe redirect', async () => {
    const { navigateTo, signInWithPasskey } = await mountLogin({ prompt: async () => ({ id: 'cred' }) })
    expect(signInWithPasskey).toHaveBeenCalledWith({ challengeId: 'ch-1', credential: { id: 'cred' } })
    expect(navigateTo).toHaveBeenCalledWith('/demo/fleet')
  })

  test('AC-4: a refused autofill answer shows auth.passkeys.failed', async () => {
    const { alertText } = await mountLogin({
      prompt: async (_a, n) => (n === 1 ? { id: 'cred' } : new Promise(() => undefined)),
      signIn: async () => { throw Object.assign(new Error('no'), { statusCode: 401 }) },
    })
    expect(alertText()).toBe(en.auth.passkeys.failed)
  })

  test('AC-5: four minutes after a start a new prompt starts with fresh options', async () => {
    const { post, signInPasskey, advance } = await mountLogin()
    await advance(MIN4 - 1000)
    expect(post).toHaveBeenCalledTimes(1)
    await advance(1000)
    expect(post).toHaveBeenCalledTimes(2)
    expect(signInPasskey).toHaveBeenLastCalledWith({ challenge: 'c2' }, true)
  })

  test('AC-6: pressing the button cancels autofill before the normal prompt with fresh options', async () => {
    const { press, cancelPasskeyPrompt, post, signInPasskey } = await mountLogin()
    cancelPasskeyPrompt.mockClear()
    await press()
    expect(cancelPasskeyPrompt).toHaveBeenCalled()
    expect(cancelPasskeyPrompt.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[1])
    expect(post).toHaveBeenCalledTimes(2)
    expect(signInPasskey).toHaveBeenLastCalledWith({ challenge: 'c2' })
  })

  test('AC-7: while the button prompt stays open past four minutes no autofill starts', async () => {
    const { press, post, advance } = await mountLogin()
    await press()
    await advance(MIN4 * 3)
    expect(post).toHaveBeenCalledTimes(2)
  })

  test('AC-8: after the button prompt is cancelled autofill starts again', async () => {
    const manual = deferred<unknown>()
    const { press, post, signInPasskey } = await mountLogin({
      prompt: (a) => (a ? new Promise(() => undefined) : manual.promise),
    })
    await press()
    manual.reject(cancelErr())
    await flush()
    expect(post).toHaveBeenCalledTimes(3)
    expect(signInPasskey).toHaveBeenLastCalledWith({ challenge: 'c3' }, true)
  })

  test('AC-9: submitting the password form cancels the autofill prompt', async () => {
    const pending = deferred<unknown>()
    const { submit, cancelPasskeyPrompt, post, advance, login } = await mountLogin({ login: () => pending.promise })
    cancelPasskeyPrompt.mockClear()
    await submit()
    expect(cancelPasskeyPrompt).toHaveBeenCalledTimes(1)
    expect(cancelPasskeyPrompt.mock.invocationCallOrder[0]).toBeLessThan(login.mock.invocationCallOrder[0])
    await advance(MIN4 * 2)
    expect(post).toHaveBeenCalledTimes(1)
  })

  test('AC-10: after the API refuses the password autofill starts again', async () => {
    const { submit, post } = await mountLogin({ login: async () => { throw Object.assign(new Error('bad'), { statusCode: 401 }) } })
    await submit()
    expect(post).toHaveBeenCalledTimes(2)
  })

  test('AC-11: after the API refuses an autofill answer autofill starts again', async () => {
    const { post } = await mountLogin({
      prompt: async (_a, n) => (n === 1 ? { id: 'cred' } : new Promise(() => undefined)),
      signIn: async () => { throw Object.assign(new Error('no'), { statusCode: 401 }) },
    })
    expect(post).toHaveBeenCalledTimes(2)
  })

  test('AC-12: a button press while the autofill options request is open means its answer opens no prompt', async () => {
    const late = deferred<unknown>()
    const { press, signInPasskey, post } = await mountLogin({
      postImpl: async (n) => (n === 1 ? late.promise : { challengeId: 'ch-2', options: { challenge: 'c2' } }),
    })
    await press()
    expect(signInPasskey).toHaveBeenCalledTimes(1)
    late.resolve({ challengeId: 'ch-1', options: { challenge: 'c1' } })
    await flush()
    expect(post).toHaveBeenCalledTimes(2)
    expect(signInPasskey).toHaveBeenCalledTimes(1)
    expect(signInPasskey).toHaveBeenLastCalledWith({ challenge: 'c2' })
  })

  test('AC-6 (B1): while an autofill sign-in awaits the API, a button press starts no second login', async () => {
    const late = deferred<void>()
    let calls = 0
    const { press, navigateTo, signInWithPasskey } = await mountLogin({
      prompt: async (a) => (a ? { id: 'cred' } : new Promise(() => undefined)),
      signIn: () => (++calls === 1 ? late.promise : new Promise(() => undefined)),
    })
    expect(signInWithPasskey).toHaveBeenCalledTimes(1)
    await press()
    expect(signInWithPasskey).toHaveBeenCalledTimes(1)
    late.resolve()
    await flush()
    expect(navigateTo).toHaveBeenCalledTimes(1)
  })

  test('AC-6 (B1): a refusal of the one outstanding autofill sign-in is shown and nothing else ran', async () => {
    const late = deferred<void>()
    let calls = 0
    const { press, alertText, signInWithPasskey } = await mountLogin({
      prompt: async (a) => (a ? { id: 'cred' } : new Promise(() => undefined)),
      signIn: () => (++calls === 1 ? late.promise : new Promise(() => undefined)),
    })
    await press()
    expect(signInWithPasskey).toHaveBeenCalledTimes(1)
    late.reject(Object.assign(new Error('no'), { statusCode: 401 }))
    await flush()
    expect(alertText()).not.toBe('')
  })

  test('password success leaves autofill stopped during slow navigation', async () => {
    const navigation = deferred<void>()
    const { navigateTo, post, submit, advance } = await mountLogin({ login: async () => ({ status: 'signedIn' }) })
    navigateTo.mockReturnValue(navigation.promise)
    await submit()
    expect(navigateTo).toHaveBeenCalledWith('/demo/fleet')
    await advance(MIN4 * 2)
    expect(post).toHaveBeenCalledTimes(1)
    navigation.resolve()
  })

  test.each(['pending', 'refused', 'unmounted'])('late explicit options are ignored after password takeover or unmount (%s)', async state => {
    const options = deferred<unknown>()
    const password = deferred<unknown>()
    const { mounted, press, submit, post, signInPasskey, advance } = await mountLogin({
      postImpl: async n => n === 2 ? options.promise : { options: { challenge: `c${n}` } },
      login: () => password.promise,
    })
    await press()
    if (state === 'unmounted') mounted.unmount()
    else await submit()
    if (state === 'refused') {
      password.reject(new Error('bad password'))
      await flush()
      expect(signInPasskey).toHaveBeenLastCalledWith({ challenge: 'c3' }, true)
    }
    options.resolve({ options: { challenge: 'stale' } })
    await flush()
    expect(signInPasskey).toHaveBeenCalledTimes(state === 'refused' ? 2 : 1)
    await advance(MIN4)
    expect(post).toHaveBeenCalledTimes(state === 'refused' ? 4 : 2)
  })

  test.each([true, false])('real useAuth session lock preserves verification (autofill=%s)', async autofill => {
    const answer = deferred<unknown>()
    const fetch = jest.fn(() => answer.promise)
    const { press, navigateTo, post, submit } = await mountLogin({ autofill, fetch, prompt: async () => ({ id: 'cred' }) })
    if (!autofill) await press()
    await submit()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/auth/login/passkey', expect.anything())
    answer.resolve({ user: { id: 'user' } })
    await flush()
    expect(navigateTo).toHaveBeenCalledWith('/demo/fleet')
    expect(post).toHaveBeenCalledTimes(1)
  })

  test('only the remounted page redirects after a pending password login succeeds', async () => {
    const answer = deferred<unknown>()
    const fetch = jest.fn(() => answer.promise)
    const first = await mountLogin({ fetch })
    await first.submit()
    expect(fetch).toHaveBeenCalledWith('/api/auth/login', expect.anything())
    first.mounted.unmount()
    const current = await mountLogin({ fetch })
    answer.resolve({ user: { id: 'user' } })
    await flush()
    expect(first.navigateTo).not.toHaveBeenCalled()
    expect(current.navigateTo).toHaveBeenCalledTimes(1)
    expect(current.post).not.toHaveBeenCalled()
    current.mounted.unmount()
  })

  test.each(['accepted', 'refused'])('remounted login follows the outstanding passkey result (%s)', async result => {
    const answer = deferred<unknown>()
    const fetch = jest.fn(() => answer.promise)
    const first = await mountLogin({ fetch, prompt: async () => ({ id: 'cred' }) })
    expect(fetch).toHaveBeenCalledWith('/api/auth/login/passkey', expect.anything())
    first.mounted.unmount()
    const current = await mountLogin({ fetch })
    expect(current.post).not.toHaveBeenCalled()
    if (result === 'accepted') {
      answer.resolve({ user: { id: 'user' } })
      await flush()
      expect(current.navigateTo).toHaveBeenCalledTimes(1)
      expect(current.navigateTo).toHaveBeenCalledWith('/demo/fleet')
      await current.press()
      await current.submit()
      await current.advance(MIN4)
      expect(current.post).not.toHaveBeenCalled()
    } else {
      answer.reject(new Error('refused'))
      await flush()
      expect(current.navigateTo).not.toHaveBeenCalled()
      expect(current.signInPasskey).toHaveBeenCalledWith({ challenge: 'c1' }, true)
    }
    expect(first.navigateTo).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    current.mounted.unmount()
  })

  test.each([true, false])('real useAuth session lock preserves refusal (autofill=%s)', async autofill => {
    const answer = deferred<unknown>()
    const { press, alertText, post, navigateTo } = await mountLogin({
      autofill, fetch: () => answer.promise,
      prompt: async (_, n) => n === 1 ? { id: 'cred' } : new Promise(() => undefined),
    })
    if (!autofill) await press()
    answer.reject(new Error('refused'))
    await flush()
    expect(alertText()).toBe(en.auth.passkeys.failed)
    expect(navigateTo).not.toHaveBeenCalled()
    expect(post).toHaveBeenCalledTimes(autofill ? 2 : 1)
  })

  test('AC-13: a failed autofill options request shows no error and retries after four minutes', async () => {
    const { alertText, post, advance } = await mountLogin({
      postImpl: async (n) => { if (n === 1) throw new Error('boom'); return { challengeId: 'ch-2', options: {} } },
    })
    expect(alertText()).toBe('')
    await advance(MIN4)
    expect(post).toHaveBeenCalledTimes(2)
  })

  test('AC-14: unmounting cancels the pending autofill prompt', async () => {
    const { mounted, cancelPasskeyPrompt } = await mountLogin()
    cancelPasskeyPrompt.mockClear()
    mounted.unmount()
    expect(cancelPasskeyPrompt).toHaveBeenCalled()
  })

  test('AC-15: four minutes after unmount no sign-in options are requested', async () => {
    const { mounted, post, advance } = await mountLogin()
    mounted.unmount()
    await advance(MIN4 * 2)
    expect(post).toHaveBeenCalledTimes(1)
  })
})
