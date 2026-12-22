import { describe, test, expect, jest } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import en from '../../i18n/locales/en.json'

const webDir = join(__dirname, '../..')
const loginPath = join(webDir, 'pages', 'login.vue')

// `webFile` builds an absolute path from this file's own location: a cwd-relative
// `pages/login.vue` only resolves when jest happens to run from apps/web.
test('AC-2 real login mount renders the English subtitle', () => {
  const mounted = mountSfc(webFile('pages', 'login.vue'), {
    globals: {
      useI18n: () => ({ t: (key: string) => key.split('.').reduce((value: unknown, part) => (value as Record<string, unknown>)[part], en as unknown) as string }),
      useAuth: () => ({ login: jest.fn(async () => ({ status: 'signedIn' })) }),
      useRegistrationStatus: () => ({ open: false, load: jest.fn() }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useRoute: () => ({ query: {} }),
    },
    components: { FormField: { template: '<div><slot :componentField="{}" /></div>' }, FormItem: { template: '<div><slot /></div>' }, FormLabel: { template: '<label><slot /></label>' }, FormControl: { template: '<div><slot /></div>' }, FormMessage: { template: '<div />' }, Input: { template: '<input />' }, Button: { template: '<button><slot /></button>' }, PasskeySignIn: { template: '<div />' }, NuxtLink: { template: '<a><slot /></a>' } },
  })
  expect(mounted.text()).toContain('Tickets, threads and agent runs')
  mounted.unmount()
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — pages/login.vue uses VeeValidate with toTypedSchema wrapping a Zod schema
// ──────────────────────────────────────────────────────────────────────────────

describe('AC2: pages/login.vue exists', () => {
  test('file is present at pages/login.vue', () => {
    expect(existsSync(loginPath)).toBe(true)
  })
})

describe('AC2: pages/login.vue uses VeeValidate', () => {
  test('source imports useForm from vee-validate', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('useForm')
    expect(source).toContain('vee-validate')
  })

  test('source imports toTypedSchema from ~/lib/zod-vee-adapter', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('toTypedSchema')
    expect(source).toContain('~/lib/zod-vee-adapter')
  })

  test('source uses toTypedSchema() wrapping a zod object', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('toTypedSchema(')
    expect(source).toContain('z.object(')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — Email field validated as z.string().email()
// ──────────────────────────────────────────────────────────────────────────────

describe('AC3: email field validated as z.string().email()', () => {
  test('source uses z.string().email() for the email field', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('email: z.string()')
    expect(source).toContain('.email(')
  })

  test('source references an email field in the zod schema', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('email: z.string()')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC4 — Password field validated as z.string().min(8)
// ──────────────────────────────────────────────────────────────────────────────

// R3-51: the sign-in form asks only for a password; an empty one is required, with no length rule.
describe('AC4: password field validated as z.string().min(1) on login', () => {
  test('source uses z.string().min(1) for the password field', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('password: z.string().min(1')
    expect(source).not.toContain('passwordMin')
  })

  test('source references a password field in the zod schema', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('password: z.string().min(1')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC5 — definePageMeta({ layout: 'auth' }) present
// ──────────────────────────────────────────────────────────────────────────────

describe("AC5: definePageMeta({ layout: 'auth' }) present", () => {
  test('source calls definePageMeta', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('definePageMeta(')
  })

  test("source sets layout: 'auth' in definePageMeta", () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toMatch(/definePageMeta\s*\(\s*\{[^}]*layout\s*:\s*['"]auth['"]/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC6 — toast.success shown on successful login
// ──────────────────────────────────────────────────────────────────────────────

describe('AC6: toast.success shown on successful login', () => {
  test('source gets toast from useAppToast helper', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('useAppToast(')
  })

  test('source calls toast.success on login success', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('toast.success(')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC7 — toast.error shown on API failure
// ──────────────────────────────────────────────────────────────────────────────

describe('AC7: toast.error shown on API failure', () => {
  test('source calls toast.error on login failure', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('toast.error(')
  })

  test('source has try/catch or error handling around login call', () => {
    const source = readFileSync(loginPath, 'utf-8')
    const hasTryCatch = source.includes('try {') || source.includes('try{')
    const hasCatchCallback = source.includes('.catch(')
    expect(hasTryCatch || hasCatchCallback).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC8 — No console.log statements
// ──────────────────────────────────────────────────────────────────────────────

describe('AC8: no console.log statements in pages/login.vue', () => {
  test('source does not contain console.log', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).not.toContain('console.log')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Integration: useAuth().login() is called on submit
// ──────────────────────────────────────────────────────────────────────────────

describe('Slice 4: login page hides the register link when registration is closed', () => {
  test('the create-account paragraph is conditional on the registration status', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('useRegistrationStatus()')
    expect(source).toMatch(/<p[^>]*v-if="registrationOpen"/)
  })
})

describe('Integration: useAuth composable called on form submit', () => {
  test('source imports or calls useAuth', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('useAuth')
  })

  test('source calls login() method from useAuth', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('.login(')
  })

  test('source uses handleSubmit from vee-validate to wrap form submission', () => {
    const source = readFileSync(loginPath, 'utf-8')
    expect(source).toContain('handleSubmit')
  })
})
