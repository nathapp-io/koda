/**
 * account-passkeys US-010 — passkey autofill on the login page: the real page with the real
 * PasskeySignIn. The browser wrapper and API are mocked. Session-lock tests use real useAuth
 * instances with shared state and a deferred BFF response.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { loadSfc, loadSourceModule, mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { computed, ref } from 'vue'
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

const formComponents = {
  FormField: { template: '<div><slot :componentField="{}" /></div>' },
  FormItem: { template: '<div><slot /></div>' },
  FormLabel: { template: '<label><slot /></label>' },
  FormControl: { template: '<div><slot /></div>' },
  FormMessage: { template: '<div />' },
  Input: { template: '<input />' },
  Button: { template: '<button><slot /></button>' },
  NuxtLink: { template: '<a><slot /></a>' },
}

async function submitForm(mounted: Mounted) {
  const form = mounted.find('form')[0]
  ;(form.props.onSubmit as (e: unknown) => unknown)({ preventDefault: () => undefined })
  await flush()
}

async function mountAccountCreation(page: 'register' | 'invite', fetch: () => Promise<unknown>) {
  Object.assign(globalThis, { computed, $fetch: fetch, useState })
  const navigateTo = jest.fn()
  const toast = { success: jest.fn(), error: jest.fn() }
  const mounted = mountSfc(webFile('pages', page === 'register' ? 'register.vue' : 'invite/[token].vue'), {
    globals: {
      useAuth, navigateTo, useHead: jest.fn(),
      useI18n: () => ({ t: translate }),
      useApi: () => ({ $api: { get: async () => ({ projectSlug: 'invited', projectName: 'Invited' }) } }),
      useRoute: () => ({ params: { token: 'tok' } }),
      useRegistrationStatus: () => ({ open: true, loaded: true, load: jest.fn() }),
      useAppToast: () => toast,
    },
    alias: {
      'vee-validate': { useForm: () => ({
        handleSubmit: (fn: (v: unknown) => unknown) => () => fn({ name: 'A', email: 'a@b.c', password: 'password' }),
        defineField: () => [ref('')], errors: {},
      }) },
      '~/lib/zod-vee-adapter': { toTypedSchema: (schema: unknown) => schema },
    },
    components: { ...formComponents, Label: formComponents.FormLabel, LoadingState: { template: '<div />' } },
  })
  await flush()
  await submitForm(mounted)
  return { mounted, navigateTo, toast }
}

function loginMiddleware() {
  // During middleware Nuxt returns the target; only the guard's return value redirects.
  const navigateTo = jest.fn((target: string) => target)
  const toast = { success: jest.fn() }
  Object.assign(globalThis, { useNuxtApp: () => ({ $i18n: { t: translate } }) })
  const middleware = loadSourceModule(webFile('middleware', 'auth.global.ts'), {
    useAuth, navigateTo, useAppToast: () => toast, defineNuxtRouteMiddleware: (fn: unknown) => fn,
  }).default as (to: unknown) => Promise<unknown>
  const enter = () => middleware({ path: '/login', query: { redirect: '/demo/fleet' } })
  return { enter, navigateTo, toast }
}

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
  const toast = { success: jest.fn(), error: jest.fn() }
  if (setup.fetch) Object.assign(globalThis, { computed, $fetch: setup.fetch, useState })
  const globals = {
    useI18n: () => ({ t: translate }),
    useApi: () => ({ $api: { get, post } }),
    useAuth: setup.fetch ? useAuth : () => ({ login, signInWithPasskey }),
    useRegistrationStatus: () => ({ open: false, load: jest.fn() }),
    useAppToast: () => toast,
    useRoute: () => ({ query: { redirect: '/demo/fleet' } }),
    useHead: jest.fn(),
    navigateTo,
  }
  const alias = {
    'vee-validate': { useForm: () => ({ handleSubmit: (fn: (v: unknown) => unknown) => () => fn({ email: 'a@b.c', password: 'pw', code: '123456' }), setFieldValue: jest.fn() }) },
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
      RecoveryCodesPanel: { template: '<div />' },
      TwoFactorSetupPanel: { template: '<div />' },
      PasskeySignIn: loadSfc(webFile('components', 'PasskeySignIn.vue'), globals, alias),
      ...formComponents,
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
  const submit = () => submitForm(mounted)
  const advance = async (ms: number) => { jest.advanceTimersByTime(ms); await flush() }
  return { mounted, toast, post, signInPasskey, cancelPasskeyPrompt, signInWithPasskey, login, navigateTo, alertText, press, submit, advance }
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
    for (const key of ['computed', '$fetch', 'useState', 'useNuxtApp']) {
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

  test.each(['null', 'unauthorized', 'unavailable'])('a late /auth/me response (%s) cannot undo sign-in during login middleware', async result => {
    const verification = deferred<unknown>()
    const probe = deferred<unknown>()
    const fetch = jest.fn(() => probe.promise).mockReturnValueOnce(verification.promise)
    const first = await mountLogin({ fetch, prompt: async () => ({ id: 'cred' }) })
    expect(fetch).toHaveBeenCalledWith('/api/auth/login/passkey', expect.anything())
    first.mounted.unmount()
    const { enter, navigateTo, toast } = loginMiddleware()
    const navigation = enter()
    expect(fetch).toHaveBeenLastCalledWith('/api/auth/me')
    verification.resolve({ user: { id: 'user' } })
    await flush()
    expect(useAuth().isAuthenticated.value).toBe(true)
    if (result === 'null') probe.resolve({ user: null })
    else probe.reject({ statusCode: result === 'unauthorized' ? 401 : 503 })
    await navigation
    expect(useAuth().user.value).toEqual({ id: 'user' })
    expect(useAuth().sessionUnavailable.value).toBe(false)
    expect(navigateTo).toHaveBeenCalledTimes(1)
    expect(navigateTo).toHaveBeenCalledWith('/demo/fleet')
    expect(first.navigateTo).not.toHaveBeenCalled()
    expect(first.toast.success).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith(en.toast.loggedIn)
    expect(toast.success.mock.invocationCallOrder[0]).toBeLessThan(navigateTo.mock.invocationCallOrder[0])
    await enter()
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  test('login middleware that resumes before the sign-in settles still shows the success message', async () => {
    const verification = deferred<unknown>()
    const probe = deferred<unknown>()
    const fetch = jest.fn(() => probe.promise).mockReturnValueOnce(verification.promise)
    const first = await mountLogin({ fetch, prompt: async () => ({ id: 'cred' }) })
    first.mounted.unmount()
    const { enter, toast } = loginMiddleware()
    const navigation = enter()
    expect(fetch).toHaveBeenLastCalledWith('/api/auth/me')
    // No await in between: the middleware reads the attempt after setSession() but before issuing() resumes.
    probe.resolve({ user: null })
    verification.resolve({ user: { id: 'user' } })
    await expect(navigation).resolves.toBe('/demo/fleet')
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith(en.toast.loggedIn)
  })

  test.each([401, 403])('a late refresh rejection (%i) cannot undo a replacement passkey session', async statusCode => {
    const verification = deferred<unknown>()
    const refresh = deferred<unknown>()
    const fetch = jest.fn(() => verification.promise).mockReturnValueOnce(refresh.promise)
    Object.assign(globalThis, { computed, $fetch: fetch, useState })
    const pending = useAuth().refreshSession()
    expect(fetch).toHaveBeenCalledWith('/api/auth/refresh', expect.anything())
    const first = await mountLogin({ fetch, prompt: async () => ({ id: 'cred' }) })
    expect(fetch).toHaveBeenLastCalledWith('/api/auth/login/passkey', expect.anything())
    first.mounted.unmount()
    verification.resolve({ user: { id: 'new' } })
    await flush()
    expect(useAuth().user.value).toEqual({ id: 'new' })
    refresh.reject({ statusCode })
    await pending
    expect(useAuth().user.value).toEqual({ id: 'new' })
    const current = await mountLogin({ fetch })
    expect(current.navigateTo).toHaveBeenCalledWith('/demo/fleet')
    expect(current.toast.success).toHaveBeenCalledTimes(1)
    current.mounted.unmount()
  })

  test.each(['register', 'invite'] as const)('login middleware preserves the %s destination when acceptance wins the probe race', async page => {
    const acceptance = deferred<unknown>()
    const probe = deferred<unknown>()
    const fetch = jest.fn(() => probe.promise).mockReturnValueOnce(acceptance.promise)
    const first = await mountAccountCreation(page, fetch)
    first.navigateTo.mockImplementation(target => target)
    const { enter, toast } = loginMiddleware()
    const navigation = enter()
    expect(fetch).toHaveBeenLastCalledWith('/api/auth/me')
    acceptance.resolve({ user: { id: 'new' } })
    await flush()
    probe.resolve({ user: null })
    await expect(navigation).resolves.toBe(page === 'register' ? '/' : '/invited')
    expect(toast.success).not.toHaveBeenCalled()
    expect(first.toast.success).toHaveBeenCalledTimes(page === 'register' ? 1 : 0)
    first.mounted.unmount()
    // The account destination must not override later authenticated visits.
    await expect(enter()).resolves.toBe('/demo/fleet')
  })

  test.each(['register', 'invite'] as const)('login leaves pending %s navigation to its original handler', async page => {
    const answer = deferred<unknown>()
    const fetch = jest.fn(() => answer.promise)
    const first = await mountAccountCreation(page, fetch)
    expect(fetch).toHaveBeenCalledWith(page === 'register' ? '/api/auth/register' : '/api/invites/tok/accept', expect.anything())
    first.mounted.unmount()
    const current = await mountLogin({ fetch })
    await current.submit()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(current.post).not.toHaveBeenCalled()
    answer.resolve({ user: { id: 'user' } })
    await flush()
    expect(first.navigateTo).toHaveBeenCalledTimes(1)
    expect(first.navigateTo).toHaveBeenCalledWith(page === 'register' ? '/' : '/invited')
    expect(first.toast.success).toHaveBeenCalledTimes(page === 'register' ? 1 : 0)
    expect(current.navigateTo).not.toHaveBeenCalled()
    expect(current.toast.success).not.toHaveBeenCalled()
    expect(current.post).not.toHaveBeenCalled()
    current.mounted.unmount()
  })

  test('only the remounted page redirects after pending two-factor verification succeeds', async () => {
    const answer = deferred<unknown>()
    const fetch = jest.fn(() => answer.promise).mockResolvedValueOnce({ twoFactorRequired: true, challengeToken: 'token' })
    const first = await mountLogin({ fetch })
    await first.submit()
    expect(first.mounted.one('[data-testid="login-2fa-form"]')).toBeDefined()
    await first.submit()
    expect(fetch).toHaveBeenLastCalledWith('/api/auth/login/2fa', {
      method: 'POST', body: { challengeToken: 'token', '2fa': '123456' },
    })
    first.mounted.unmount()
    const current = await mountLogin({ fetch })
    answer.resolve({ user: { id: 'user' } })
    await flush()
    expect(first.navigateTo).not.toHaveBeenCalled()
    expect(first.toast.success).not.toHaveBeenCalled()
    expect(current.navigateTo).toHaveBeenCalledTimes(1)
    expect(current.navigateTo).toHaveBeenCalledWith('/demo/fleet')
    expect(current.toast.success).toHaveBeenCalledTimes(1)
    expect(current.post).not.toHaveBeenCalled()
    current.mounted.unmount()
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

  test('a second login mount cannot take a passkey result from its still-mounted owner', async () => {
    const answer = deferred<unknown>()
    const fetch = jest.fn(() => answer.promise)
    const owner = await mountLogin({ fetch, prompt: async () => ({ id: 'cred' }) })
    const other = await mountLogin({ fetch })
    answer.resolve({ user: { id: 'user' } })
    await flush()
    expect(owner.navigateTo).toHaveBeenCalledTimes(1)
    expect(other.navigateTo).not.toHaveBeenCalled()
    expect(other.toast.success).not.toHaveBeenCalled()
    expect(other.post).not.toHaveBeenCalled()
    owner.mounted.unmount()
    other.mounted.unmount()
  })

  test.each(['accepted', 'refused'])('a passkey result between middleware and page setup is handled once (%s)', async result => {
    const answer = deferred<unknown>()
    const fetch = jest.fn(() => answer.promise)
    const first = await mountLogin({ fetch, prompt: async () => ({ id: 'cred' }) })
    first.mounted.unmount()
    if (result === 'accepted') answer.resolve({ user: { id: 'user' } })
    else answer.reject(new Error('refused'))
    await flush()
    const current = await mountLogin({ fetch })
    if (result === 'accepted') {
      expect(current.navigateTo).toHaveBeenCalledWith('/demo/fleet')
      expect(current.post).not.toHaveBeenCalled()
    } else {
      expect(current.alertText()).toBe(en.auth.passkeys.failed)
      expect(current.toast.error).toHaveBeenCalledTimes(1)
      expect(current.post).toHaveBeenCalledTimes(1)
    }
    current.mounted.unmount()
    const next = await mountLogin({ fetch })
    expect(next.navigateTo).not.toHaveBeenCalled()
    expect(next.toast.error).not.toHaveBeenCalled()
    next.mounted.unmount()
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
      expect(current.alertText()).toBe(en.auth.passkeys.failed)
      expect(current.toast.error).toHaveBeenCalledTimes(1)
      expect(first.toast.error).not.toHaveBeenCalled()
      expect(current.toast.error.mock.invocationCallOrder[0]).toBeLessThan(current.post.mock.invocationCallOrder[0])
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
