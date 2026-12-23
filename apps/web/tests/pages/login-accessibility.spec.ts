import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { h } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'

// R3-51: labels are associated, placeholders do not look like values, the login password rule is
// "required" only, a wrong password is announced inline, and the error line is reserved so the card
// does not jump.
const file = webFile('pages', 'login.vue')

/** A render stub that forwards its attrs to one element, so `for`, `id`, `type` and `placeholder` survive. */
const attrStub = (tag: string) => ({
  inheritAttrs: false,
  setup(_props: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) {
    return () => h(tag, attrs, slots.default?.() as never)
  },
})

interface LoginMount { mounted: Mounted; login: jest.Mock; toastError: jest.Mock; schema: { value?: unknown } }

function mountLogin(loginImpl: () => Promise<unknown> = async () => ({ status: 'signedIn' })): LoginMount {
  const login = jest.fn(loginImpl)
  const toastError = jest.fn()
  const schema: { value?: unknown } = {}
  const useForm = () => ({ handleSubmit: (fn: (values: { email: string; password: string }) => unknown) => () => fn({ email: 'a@b.com', password: 'wrong-password' }) })
  const mounted = mountSfc(file, {
    globals: {
      useRoute: () => ({ query: {} }),
      useRegistrationStatus: () => ({ open: false, load: jest.fn() }),
      useHead: jest.fn(),
      useAuth: () => ({ login }),
      useAppToast: () => ({ success: jest.fn(), error: toastError }),
      useI18n: () => enI18n(),
      navigateTo: jest.fn(),
      onMounted: (fn: () => void) => fn(),
      ref: Vue.ref,
    },
    alias: {
      'vee-validate': { useForm },
      '~/lib/zod-vee-adapter': { toTypedSchema: (s: unknown) => { schema.value = s; return s } },
      '~/composables/useApi': apiModule,
    },
    components: {
      FormField: { template: '<div><slot :componentField="{}" /></div>' },
      FormItem: { template: '<div><slot /></div>' },
      FormLabel: { inheritAttrs: false, setup(_p: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) { return () => h('label', attrs, slots.default?.() as never) } },
      FormControl: { template: '<div><slot /></div>' },
      FormMessage: { template: '<div />' },
      Input: attrStub('input'),
      Button: attrStub('button'),
      PasskeySignIn: { template: '<div />' }, NuxtLink: attrStub('a'),
    },
  })
  return { mounted, login, toastError, schema }
}

const byType = (m: Mounted, type: string): FakeNode => m.find(`[type="${type}"]`)[0] as FakeNode

describe('login accessibility and copy (R3-51)', () => {
  test('each input is named by a real label associated through for and id', () => {
    const { mounted } = mountLogin()
    const email = byType(mounted, 'email')
    const password = byType(mounted, 'password')
    expect(typeof email.props.id).toBe('string')
    expect(typeof password.props.id).toBe('string')
    const labels = mounted.find('label')
    expect(labels.some(label => label.props.for === email.props.id && mounted.textOf(label) === 'Email')).toBe(true)
    expect(labels.some(label => label.props.for === password.props.id && mounted.textOf(label) === 'Password')).toBe(true)
    mounted.unmount()
  })

  test('the password placeholder does not look like a filled value', () => {
    const { mounted } = mountLogin()
    const placeholder = String(byType(mounted, 'password').props.placeholder)
    expect(placeholder).toBe('Enter your password')
    expect(placeholder).not.toMatch(/•/)
    mounted.unmount()
  })

  test('the login password rule asks only for a password: an empty one is required, a short one is accepted', () => {
    const { mounted, schema } = mountLogin()
    const parse = schema.value as { safeParse: (v: unknown) => { success: boolean; error?: { issues: { message: string }[] } } }
    const empty = parse.safeParse({ email: 'a@b.com', password: '' })
    expect(empty.success).toBe(false)
    expect(empty.error?.issues.map(issue => issue.message)).toEqual(['Password is required'])
    expect(parse.safeParse({ email: 'a@b.com', password: 'short' }).success).toBe(true)
    mounted.unmount()
  })

  test('a wrong password is announced inline in role=alert as well as toasted', async () => {
    const { mounted, toastError } = mountLogin(async () => { throw new ApiError(401, 'Invalid credentials', undefined, 401) })
    const submit = mounted.one('form')?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>
    await submit({ preventDefault: jest.fn() })
    await new Promise(resolve => setImmediate(resolve))
    const alert = mounted.find('[role="alert"]')[0]
    expect(alert).toBeDefined()
    expect(mounted.textOf(alert as FakeNode)).toBe('Invalid credentials')
    expect(toastError).toHaveBeenCalledWith('Invalid credentials')
    mounted.unmount()
  })

  test('the error line is rendered before any error, so the card keeps its height', () => {
    const { mounted } = mountLogin()
    const alert = mounted.find('[role="alert"]')[0]
    expect(alert).toBeDefined()
    expect(mounted.textOf(alert as FakeNode)).toBe('')
    mounted.unmount()
  })

  test('editing the email or the password clears the inline wrong-password message', async () => {
    const { mounted } = mountLogin(async () => { throw new ApiError(401, 'Invalid credentials', undefined, 401) })
    const submit = mounted.one('form')?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>
    await submit({ preventDefault: jest.fn() })
    await new Promise(resolve => setImmediate(resolve))
    const alert = () => mounted.textOf(mounted.find('[role="alert"]')[0] as FakeNode)
    expect(alert()).toBe('Invalid credentials')

    ;(byType(mounted, 'email').props['onUpdate:modelValue'] as (value: string) => void)('other@example.test')
    await Vue.nextTick()
    expect(alert()).toBe('')

    await submit({ preventDefault: jest.fn() })
    await new Promise(resolve => setImmediate(resolve))
    expect(alert()).toBe('Invalid credentials')
    ;(byType(mounted, 'password').props['onUpdate:modelValue'] as (value: string) => void)('new-password')
    await Vue.nextTick()
    expect(alert()).toBe('')
    mounted.unmount()
  })
})
