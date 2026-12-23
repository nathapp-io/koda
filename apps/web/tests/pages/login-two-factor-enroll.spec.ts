import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { h } from 'vue'
import { join } from 'path'
import { mountSfc, loadSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

const pagePath = webFile('pages', 'login.vue')
const routePath = join(__dirname, '..', '..', 'server', 'api', 'auth', 'login', '2fa', 'enroll.post.ts')
const composablePath = join(__dirname, '..', '..', 'composables', 'useAuth.ts')
const g = globalThis as Record<string, unknown>
type Handler = (event: unknown) => Promise<unknown>
const t = enI18n().t

const attrStub = (tag: string) => ({ inheritAttrs: false, setup(_p: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) { return () => h(tag, attrs, slots.default?.() as never) } })

function mountLogin(options: {
  loginResult?: unknown
  startImpl?: () => Promise<unknown>
  enrollImpl?: () => Promise<unknown>
  /** The composable the page uses: the stubs by default, or a real `useAuth()` for an envelope test. */
  auth?: unknown
  /** Mount the real `TwoFactorSetupPanel` so its QR `<img>` and secret `<code>` can be asserted. */
  realSetupPanel?: boolean
} = {}) {
  const login = jest.fn(async () => options.loginResult ?? { status: 'signedIn' })
  const startEnrollment = options.startImpl === undefined
    ? jest.fn(async () => ({ secret: 'secret', otpauthUrl: 'otpauth://test', qrCodeDataUrl: 'data:image/png;base64,qr' }))
    : jest.fn(options.startImpl)
  const enrollTwoFactor = jest.fn(options.enrollImpl ?? (async () => ({ id: 'u1' })))
  const navigateTo = jest.fn()
  const toastError = jest.fn()
  const submitValues: { current: Record<string, unknown> } = { current: { email: 'a@b.com', password: 'pw' } }
  const alias: Record<string, unknown> = { '~/composables/useApi': apiModule, 'vee-validate': { useForm: () => ({ handleSubmit: (fn: (v: Record<string, unknown>) => Promise<unknown>) => () => fn(submitValues.current), setFieldValue: jest.fn() }) }, '~/lib/zod-vee-adapter': { toTypedSchema: (schema: unknown) => schema } }
  const mounted = mountSfc(pagePath, {
    globals: {
      useRoute: () => ({ query: { redirect: '/demo/fleet' } }), useRegistrationStatus: () => ({ open: false, load: jest.fn() }), useHead: jest.fn(),
      useAuth: () => options.auth ?? { login, startEnrollment, enrollTwoFactor }, useAppToast: () => ({ success: jest.fn(), error: toastError }), useI18n: () => enI18n(), navigateTo,
      onMounted: (fn: () => void) => fn(), ref: Vue.ref,
    }, alias,
    components: {
      FormField: { template: '<div><slot :componentField="{}" /></div>' }, FormItem: { template: '<div><slot /></div>' }, FormLabel: attrStub('label'), FormControl: { template: '<div><slot /></div>' }, FormMessage: { template: '<div />' },
      Input: attrStub('input'), Button: attrStub('button'), PasskeySignIn: { template: '<div />' }, NuxtLink: attrStub('a'),
      TwoFactorSetupPanel: options.realSetupPanel === true
        ? loadSfc(webFile('components', 'TwoFactorSetupPanel.vue'), { useI18n: () => enI18n() })
        : { props: ['setup'], emits: ['submit-code'], template: '<div data-testid="setup-panel"><span>{{ setup.secret }}</span><button type="button" data-testid="setup-submit" @click="$emit(\'submit-code\', \'654321\')">submit-code</button></div>' },
      RecoveryCodesPanel: { props: ['codes'], emits: ['done'], template: '<div data-testid="recovery-panel"><span v-for="code in codes">{{ code }}</span><button type="button" data-testid="recovery-continue" @click="$emit(\'done\')">Continue</button></div>' },
    },
  })
  return { mounted, login, startEnrollment, enrollTwoFactor, navigateTo, submitValues }
}

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 4)) }
const submit = async (mounted: Mounted, selector: string) => { const n = mounted.one(selector); if (!n) throw new Error(`missing ${selector}`); await (n.props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault: jest.fn() }); await settle() }
const click = async (mounted: Mounted, selector: string) => {
  const n = mounted.one(selector === 'setup-panel' ? '[data-testid="setup-submit"]' : selector === 'recovery-panel' ? '[data-testid="recovery-continue"]' : `[data-testid="${selector}"]`)
  if (!n) throw new Error(`missing ${selector}`)
  ;(n.props.onClick as () => void)()
  await settle()
}

let composableEnv: { user: { value: unknown }; fetch: jest.Mock }
async function loadAuth() {
  const mod = await import(composablePath) as { useAuth: () => { enrollTwoFactor: (token: string, code: string) => Promise<string[]>; startEnrollment: (token: string) => Promise<unknown>; user: { value: unknown } } }
  return mod.useAuth()
}

beforeEach(() => {
  const user = Vue.ref<unknown>(null)
  const fetch = jest.fn(async () => ({ user: { id: 'u1' }, recoveryCodes: ['one', 'two'] }))
  ;(globalThis as Record<string, unknown>).useState = (key: string) => key === 'koda_user' ? user : Vue.ref(false)
  ;(globalThis as Record<string, unknown>).computed = Vue.computed
  ;(globalThis as Record<string, unknown>).$fetch = fetch
  composableEnv = { user, fetch }
  g.defineEventHandler = (handler: unknown) => handler
  g.readBody = async () => ({ challengeToken: 'ch-2', '2fa': '111222' })
  g.forwardToApi = jest.fn(async () => ({ status: 200, body: { ret: 0, data: { accessToken: 'at', refreshToken: 'rt', user: { id: 'u1' }, recoveryCodes: ['one', 'two'] } } }))
  g.unwrapAuth = (body: { data: unknown }) => body.data
  g.setAuthCookies = jest.fn()
  g.createError = (input: unknown) => Object.assign(new Error('createError'), input)
})
afterEach(() => jest.clearAllMocks())

describe('login enforced enrollment (US-013)', () => {
  test('AC-1: BFF forwards enrollment and sets cookies only on success, returning user and codes', async () => {
    const event = { context: {} }
    const { default: handler } = await import(routePath) as { default: Handler }
    expect(await handler(event)).toEqual({ user: { id: 'u1' }, recoveryCodes: ['one', 'two'] })
    expect(g.forwardToApi).toHaveBeenCalledWith(event, '/auth/login/2fa/enroll', { method: 'POST', body: { challengeToken: 'ch-2', '2fa': '111222' } })
    expect(g.setAuthCookies).toHaveBeenCalledWith(event, { accessToken: 'at', refreshToken: 'rt' })
  })

  test('AC-2: enrollTwoFactor posts challenge and 2fa, hydrates user and resolves recovery codes', async () => {
    const auth = await loadAuth()
    await expect(auth.enrollTwoFactor('ch-2', '111222')).resolves.toEqual(['one', 'two'])
    expect(composableEnv.fetch).toHaveBeenCalledWith('/api/auth/login/2fa/enroll', { method: 'POST', body: { challengeToken: 'ch-2', '2fa': '111222' } })
    expect(composableEnv.user.value).toEqual({ id: 'u1' })
  })

  test('AC-3: required enrollment challenge renders the enrollment explanation and step', async () => {
    const { mounted } = mountLogin({ loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' } })
    await submit(mounted, 'form')
    expect(mounted.find('[data-testid="login-2fa-enroll"]')).toHaveLength(1)
    expect(mounted.text()).toContain(t('auth.twoFactor.enrollRequired'))
    mounted.unmount()
  })

  test('AC-4: startEnrollment uses setup endpoint and renders resolved setup data', async () => {
    const { mounted, startEnrollment } = mountLogin({ loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' } })
    await submit(mounted, 'form')
    await settle()
    expect(startEnrollment).toHaveBeenCalledWith('ch-2')
    const auth = await loadAuth()
    // The proxy answers the API's envelope; the composable is what turns it into the setup DTO (B1).
    composableEnv.fetch.mockResolvedValueOnce({ ret: 0, data: { secret: 'secret', otpauthUrl: 'otpauth://test', qrCodeDataUrl: 'data:image/png;base64,qr' } })
    await expect(auth.startEnrollment('ch-2')).resolves.toEqual({ secret: 'secret', otpauthUrl: 'otpauth://test', qrCodeDataUrl: 'data:image/png;base64,qr' })
    expect(composableEnv.fetch).toHaveBeenCalledWith('/api/auth/login/2fa/setup', { method: 'POST', body: { challengeToken: 'ch-2' } })
    expect(mounted.text()).toContain('secret')
    mounted.unmount()
  })

  test('AC-5: submitting the setup panel calls enrollTwoFactor with the challenge and code', async () => {
    const { mounted, enrollTwoFactor } = mountLogin({ loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' } })
    await submit(mounted, 'form'); await settle()
    await click(mounted, 'setup-panel')
    expect(enrollTwoFactor).toHaveBeenCalledWith('ch-2', '654321')
    mounted.unmount()
  })

  test('AC-6: recovery codes render after enrollment and redirect waits for Continue', async () => {
    const { mounted, navigateTo } = mountLogin({ loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' }, enrollImpl: async () => ['recover-1', 'recover-2'] })
    await submit(mounted, 'form'); await settle(); await click(mounted, 'setup-panel')
    expect(mounted.find('[data-testid="recovery-panel"]')).toHaveLength(1)
    expect(mounted.text()).toContain('recover-1')
    expect(navigateTo).not.toHaveBeenCalled()
    mounted.unmount()
  })

  test('AC-7: Continue navigates using safe redirect', async () => {
    const { mounted, navigateTo } = mountLogin({ loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' }, enrollImpl: async () => ['recover-1'] })
    await submit(mounted, 'form'); await settle(); await click(mounted, 'setup-panel'); await click(mounted, 'recovery-panel')
    expect(navigateTo).toHaveBeenCalledWith('/demo/fleet')
    mounted.unmount()
  })

  test('AC-8: expired enrollment returns to password form with challenge-expired message', async () => {
    const { mounted } = mountLogin({ loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' }, enrollImpl: async () => { throw Object.assign(new Error(), { status: 401 }) } })
    await submit(mounted, 'form'); await settle(); await click(mounted, 'setup-panel')
    expect(mounted.find('[data-testid="login-2fa-enroll"]')).toHaveLength(0)
    expect(mounted.find('[type="password"]')).toHaveLength(1)
    const error = mounted.one('[data-testid="login-error"]')
    expect(error ? mounted.textOf(error) : '').toBe(t('auth.twoFactor.challengeExpired'))
    mounted.unmount()
  })

  test('AC-9: wrong enrollment code displays API message and keeps setup step', async () => {
    const { mounted } = mountLogin({ loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' }, enrollImpl: async () => { throw Object.assign(new Error('Code is wrong'), { statusCode: 403, message: 'Code is wrong' }) } })
    await submit(mounted, 'form'); await settle(); await click(mounted, 'setup-panel')
    expect(mounted.find('[data-testid="login-2fa-enroll"]')).toHaveLength(1)
    expect(mounted.text()).toContain('Code is wrong')
    mounted.unmount()
  })

  test('AC-10: a normal two-factor challenge remains the code step, not enrollment', async () => {
    const { mounted } = mountLogin({ loginResult: { status: 'twoFactor', enrollmentRequired: false, challengeToken: 'ch-2' } })
    await submit(mounted, 'form')
    expect(mounted.find('[data-testid="login-2fa-form"]')).toHaveLength(1)
    expect(mounted.find('[data-testid="login-2fa-enroll"]')).toHaveLength(0)
    mounted.unmount()
  })

  /**
   * Branch fix B1: the setup call goes through the generic `/api/**` proxy, so the browser receives the
   * API's `JsonResponse`, not the setup DTO. These cases pin the unwrapping at the composable boundary and
   * what the real panel renders from it.
   */
  const SETUP = {
    secret: 'JBSWY3DPEHPK3PXP',
    otpauthUrl: 'otpauth://totp/Koda:user%40example.test?secret=JBSWY3DPEHPK3PXP',
    qrCodeDataUrl: 'data:image/png;base64,QR-OF-SETUP',
  }

  test('B1: startEnrollment resolves the setup DTO out of the API envelope', async () => {
    composableEnv.fetch.mockResolvedValueOnce({ ret: 0, data: SETUP })
    const auth = await loadAuth()

    await expect(auth.startEnrollment('ch-2')).resolves.toEqual(SETUP)
    expect(composableEnv.fetch).toHaveBeenCalledWith('/api/auth/login/2fa/setup', { method: 'POST', body: { challengeToken: 'ch-2' } })
  })

  test('B1: startEnrollment refuses an answer that is not a setup instead of returning it', async () => {
    composableEnv.fetch.mockResolvedValueOnce({ ret: 0, data: { secret: 'only-the-secret' } })
    const auth = await loadAuth()

    await expect(auth.startEnrollment('ch-2')).rejects.toBeInstanceOf(apiModule.ApiError)
  })

  test('B1: the enrollment step renders the QR source and the manual secret from the envelope', async () => {
    composableEnv.fetch.mockResolvedValueOnce({ ret: 0, data: SETUP })
    const realAuth = await loadAuth()
    // Only `startEnrollment` is real here: the page selects the step from `login`, which the stub answers.
    const auth = { ...realAuth, login: jest.fn(async () => ({ status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' })) }
    const { mounted } = mountLogin({ auth, realSetupPanel: true })

    await submit(mounted, 'form')
    await settle()

    const image = mounted.one('img')
    expect(image?.props.src).toBe(SETUP.qrCodeDataUrl)
    expect(image?.props.alt).toBe(t('auth.twoFactor.qrAlt'))
    expect(mounted.text()).toContain(SETUP.secret)
    mounted.unmount()
  })

  /**
   * Branch fix B6: a setup that fails for any reason other than an expired challenge must not strand the
   * user on a step with nothing to render.
   */
  test('B6: a failed setup offers Retry and Back instead of a blank step', async () => {
    const startEnrollment = jest.fn(async () => {
      throw Object.assign(new Error('Setup is temporarily unavailable'), { statusCode: 503, message: 'Setup is temporarily unavailable' })
    })
    const { mounted } = mountLogin({
      loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' },
      startImpl: startEnrollment as unknown as () => Promise<unknown>,
    })

    await submit(mounted, 'form')
    await settle()

    expect(mounted.find('[data-testid="login-2fa-enroll"]')).toHaveLength(1)
    expect(mounted.find('[data-testid="login-2fa-enroll-failed"]')).toHaveLength(1)
    expect(mounted.find('[data-testid="setup-panel"]')).toHaveLength(0)
    expect(mounted.find('[data-testid="login-2fa-enroll-retry"]')).toHaveLength(1)
    expect(mounted.find('[data-testid="login-2fa-enroll-back"]')).toHaveLength(1)
    expect(mounted.text()).toContain('Setup is temporarily unavailable')
    mounted.unmount()
  })

  test('B6: Retry after a failed setup renders the panel it could not load the first time', async () => {
    const startEnrollment = jest.fn(async () => ({ secret: SETUP.secret, otpauthUrl: SETUP.otpauthUrl, qrCodeDataUrl: SETUP.qrCodeDataUrl }))
    startEnrollment.mockRejectedValueOnce(Object.assign(new Error('network drop'), { statusCode: 502 }))
    const { mounted } = mountLogin({
      loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' },
      startImpl: startEnrollment as unknown as () => Promise<unknown>,
    })
    await submit(mounted, 'form')
    await settle()
    expect(mounted.find('[data-testid="login-2fa-enroll-failed"]')).toHaveLength(1)
    const alert = mounted.one('[data-testid="login-error"]')
    expect(alert ? mounted.textOf(alert) : '').not.toBe('')

    await click(mounted, 'login-2fa-enroll-retry')

    expect(mounted.find('[data-testid="login-2fa-enroll-failed"]')).toHaveLength(0)
    expect(mounted.find('[data-testid="setup-panel"]')).toHaveLength(1)
    expect(mounted.text()).toContain(SETUP.secret)
    expect(startEnrollment).toHaveBeenCalledTimes(2)
    // Branch fix B6: the retry that worked must not leave the first attempt's failure announced beside the
    // QR code the user has to scan now.
    const after = mounted.one('[data-testid="login-error"]')
    expect(after ? mounted.textOf(after) : '').toBe('')
    mounted.unmount()
  })

  test('B6: Back after a failed setup returns to the password form and drops the challenge', async () => {
    const startEnrollment = jest.fn(async () => {
      throw Object.assign(new Error('boom'), { statusCode: 500 })
    })
    const { mounted } = mountLogin({
      loginResult: { status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' },
      startImpl: startEnrollment as unknown as () => Promise<unknown>,
    })
    await submit(mounted, 'form')
    await settle()

    await click(mounted, 'login-2fa-enroll-back')

    expect(mounted.find('[data-testid="login-2fa-enroll"]')).toHaveLength(0)
    expect(mounted.find('[type="password"]')).toHaveLength(1)
    mounted.unmount()
  })
})
