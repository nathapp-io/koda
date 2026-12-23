/**
 * account-2fa US-011 — the sign-in code step.
 *
 * A password that answers a two-factor challenge must swap the password form for the code form, and
 * the page must not look signed in until the code step succeeds. The step's own failures are split:
 * an expired challenge (401) sends the user back to the password step, a wrong code (403) keeps the
 * code form and shows the API's message.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { h } from 'vue'
import { mountSfc, loadSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'

const file = webFile('pages', 'login.vue')
const t = enI18n().t

/** A stub that forwards its attrs to one element, so `id`, `type`, `inputmode` and `autocomplete` survive. */
const attrStub = (tag: string) => ({
  inheritAttrs: false,
  setup(_props: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) {
    return () => h(tag, attrs, slots.default?.() as never)
  },
})

const challenge = { status: 'twoFactor', challengeToken: 'ch-1', enrollmentRequired: false }

interface LoginMount {
  mounted: Mounted
  login: jest.Mock
  verify: jest.Mock
  navigateTo: jest.Mock
  toastError: jest.Mock
  /** The values the (stubbed) form would hand its submit handler on the next submit. */
  submitValues: { current: Record<string, unknown> }
}

function mountLogin(options: { loginResult?: unknown; verifyImpl?: () => Promise<unknown>; realValidation?: boolean } = {}): LoginMount {
  const login = jest.fn(async () => options.loginResult ?? { status: 'signedIn' })
  const verify = jest.fn(options.verifyImpl ?? (async () => undefined))
  const navigateTo = jest.fn()
  const toastError = jest.fn()
  const submitValues: { current: Record<string, unknown> } = { current: { email: 'a@b.com', password: 'pw' } }
  const useForm = () => ({
    handleSubmit: (fn: (values: Record<string, unknown>) => Promise<unknown>) => () => fn(submitValues.current),
    setFieldValue: jest.fn(),
  })
  // `realValidation` keeps vee-validate and the real `FormField`/`FormMessage`: the rest of the file
  // hands the submit handler its values directly, which says nothing about the schema or the field
  // bindings. This one path drives the form the way a browser does.
  const alias: Record<string, unknown> = { '~/composables/useApi': apiModule }
  if (options.realValidation !== true) {
    alias['vee-validate'] = { useForm }
    alias['~/lib/zod-vee-adapter'] = { toTypedSchema: (schema: unknown) => schema }
  }
  const mounted = mountSfc(file, {
    globals: {
      useRoute: () => ({ query: { redirect: '/demo/fleet' } }),
      useRegistrationStatus: () => ({ open: false, load: jest.fn() }),
      useHead: jest.fn(),
      useAuth: () => ({ login, verifyTwoFactor: verify }),
      useAppToast: () => ({ success: jest.fn(), error: toastError }),
      useI18n: () => enI18n(),
      navigateTo,
      onMounted: (fn: () => void) => fn(),
      ref: Vue.ref,
    },
    alias,
    components: {
      FormField: options.realValidation === true
        ? loadSfc(webFile('components', 'ui', 'form', 'FormField.vue'))
        : { template: '<div><slot :componentField="{}" /></div>' },
      FormItem: { template: '<div><slot /></div>' },
      FormLabel: attrStub('label'),
      FormControl: { template: '<div><slot /></div>' },
      FormMessage: options.realValidation === true
        ? loadSfc(webFile('components', 'ui', 'form', 'FormMessage.vue'))
        : { template: '<div />' },
      Input: attrStub('input'),
      Button: attrStub('button'),
      PasskeySignIn: { template: '<div />' }, NuxtLink: attrStub('a'),
    },
  })
  return { mounted, login, verify, navigateTo, toastError, submitValues }
}

/** Long enough for vee-validate's debounced schema validation (5 ms) and the render that follows it. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 4))
}

const submit = async (mounted: Mounted, selector: string): Promise<void> => {
  const form = mounted.one(selector)
  if (!form) throw new Error(`no form matching ${selector}`)
  const onSubmit = form.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>
  await onSubmit({ preventDefault: jest.fn() })
  await settle()
}

const click = async (mounted: Mounted, testId: string): Promise<void> => {
  const node = mounted.one(`[data-testid="${testId}"]`)
  if (!node) throw new Error(`no node with data-testid=${testId}`)
  ;(node.props.onClick as () => void)()
  await settle()
}

const alertText = (mounted: Mounted): string => {
  const alert = mounted.one('[data-testid="login-error"]')
  return alert ? mounted.textOf(alert) : ''
}

/** Submit the password step with a working password, so the page is on the code step. */
async function reachCodeStep(options: { verifyImpl?: () => Promise<unknown> } = {}): Promise<LoginMount> {
  const mounted = mountLogin({ loginResult: challenge, ...options })
  await submit(mounted.mounted, 'form')
  mounted.submitValues.current = { code: '123456' }
  return mounted
}

describe('login code step (US-011)', () => {
  test('AC-9: a sign-in challenge swaps the password form for login-2fa-form', async () => {
    const { mounted } = await reachCodeStep()

    expect(mounted.find('[data-testid="login-2fa-form"]')).toHaveLength(1)
    expect(mounted.find('[type="password"]')).toHaveLength(0)

    mounted.unmount()
  })

  test('AC-10: the code input asks for a one-time code and a numeric keyboard', async () => {
    const { mounted } = await reachCodeStep()

    const code = mounted.find('[id="login-2fa-code"]')
    expect(code).toHaveLength(1)
    expect((code[0] as FakeNode).props.autocomplete).toBe('one-time-code')
    expect((code[0] as FakeNode).props.inputmode).toBe('numeric')

    mounted.unmount()
  })

  test('AC-11: the recovery toggle replaces the code input with the recovery input', async () => {
    const { mounted } = await reachCodeStep()

    await click(mounted, 'login-2fa-recovery-toggle')

    expect(mounted.find('[id="login-2fa-recovery"]')).toHaveLength(1)
    expect(mounted.find('[id="login-2fa-code"]')).toHaveLength(0)

    mounted.unmount()
  })

  test('AC-12: submitting 123456 verifies the challenge and then navigates like a password sign-in', async () => {
    const { mounted, verify, navigateTo } = await reachCodeStep()

    await submit(mounted, '[data-testid="login-2fa-form"]')

    expect(verify).toHaveBeenCalledWith('ch-1', { code: '123456' })
    expect(navigateTo).toHaveBeenCalledWith('/demo/fleet')

    mounted.unmount()
  })

  test('AC-13: a 401 puts the password form back and says the step expired', async () => {
    const { mounted } = await reachCodeStep({
      verifyImpl: async () => { throw new ApiError(40000, 'Your sign-in step has expired; sign in again', undefined, 401) },
    })

    await submit(mounted, '[data-testid="login-2fa-form"]')

    expect(mounted.find('[data-testid="login-2fa-form"]')).toHaveLength(0)
    expect(mounted.find('[type="password"]')).toHaveLength(1)
    expect(alertText(mounted)).toBe(t('auth.twoFactor.challengeExpired'))

    mounted.unmount()
  })

  test('AC-14: a 403 keeps the code form and shows the API message', async () => {
    const { mounted } = await reachCodeStep({
      verifyImpl: async () => { throw new ApiError(40006, 'The two-factor code is incorrect', undefined, 403) },
    })

    await submit(mounted, '[data-testid="login-2fa-form"]')

    expect(mounted.find('[data-testid="login-2fa-form"]')).toHaveLength(1)
    expect(alertText(mounted)).toBe('The two-factor code is incorrect')

    mounted.unmount()
  })
})

describe('login code step recovery path (US-011)', () => {
  let mounted: Mounted | undefined

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
  })

  test('the recovery toggle sends a recoveryCode instead of a code', async () => {
    const mountedLogin = await reachCodeStep()
    mounted = mountedLogin.mounted
    await click(mountedLogin.mounted, 'login-2fa-recovery-toggle')
    mountedLogin.submitValues.current = { code: 'ABCDE-FGHIJ' }

    await submit(mountedLogin.mounted, '[data-testid="login-2fa-form"]')

    expect(mountedLogin.verify).toHaveBeenCalledWith('ch-1', { recoveryCode: 'ABCDE-FGHIJ' })
  })

  test('the back link returns to the password form without a challenge', async () => {
    const mountedLogin = await reachCodeStep()
    mounted = mountedLogin.mounted

    await click(mountedLogin.mounted, 'login-2fa-back')

    expect(mountedLogin.mounted.find('[data-testid="login-2fa-form"]')).toHaveLength(0)
    expect(mountedLogin.mounted.find('[type="password"]')).toHaveLength(1)
    expect(mountedLogin.navigateTo).not.toHaveBeenCalled()
  })
})

describe('login code step with the real form bindings (US-011)', () => {
  /**
   * Type into a mounted input the way the browser does: `v-bind="componentField"` and the page's own
   * handler both listen for the change, so Vue hands the element an array of listeners.
   */
  const type = async (mounted: Mounted, selector: string, value: string): Promise<void> => {
    const input = mounted.one(selector)
    if (!input) throw new Error(`no input matching ${selector}`)
    const bound = input.props['onUpdate:modelValue']
    for (const handler of Array.isArray(bound) ? bound : [bound]) {
      (handler as (next: string) => void)(value)
    }
    await settle()
  }

  test('the code form validates its own field and only then verifies', async () => {
    const { mounted, login, verify, navigateTo } = mountLogin({ loginResult: challenge, realValidation: true })
    await type(mounted, '[type="email"]', 'a@b.com')
    await type(mounted, '[type="password"]', 'pw')
    await submit(mounted, 'form')

    expect(login).toHaveBeenCalledWith({ email: 'a@b.com', password: 'pw' })
    expect(mounted.find('[data-testid="login-2fa-form"]')).toHaveLength(1)

    await type(mounted, '[id="login-2fa-code"]', '12345')
    await submit(mounted, '[data-testid="login-2fa-form"]')

    expect(verify).not.toHaveBeenCalled()
    expect(mounted.text()).toContain(t('auth.twoFactor.codeInvalid'))

    await type(mounted, '[id="login-2fa-code"]', '123456')
    await submit(mounted, '[data-testid="login-2fa-form"]')

    expect(verify).toHaveBeenCalledWith('ch-1', { code: '123456' })
    expect(navigateTo).toHaveBeenCalledWith('/demo/fleet')

    mounted.unmount()
  })

  test('the password form still refuses an empty password', async () => {
    const { mounted, login } = mountLogin({ realValidation: true })
    await type(mounted, '[type="email"]', 'a@b.com')
    await submit(mounted, 'form')

    expect(login).not.toHaveBeenCalled()
    expect(mounted.text()).toContain(t('auth.validation.passwordRequired'))

    mounted.unmount()
  })
})

beforeEach(() => {
  jest.clearAllMocks()
})
