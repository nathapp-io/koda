import { describe, expect, jest, test } from '@jest/globals'
import { nextTick, reactive } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'

function mount(section?: string | string[], from?: string) {
  const query: Record<string, unknown> = {}
  if (section !== undefined) query.section = section
  if (from !== undefined) query.from = from
  const route = reactive({ query })
  const replace = jest.fn(async ({ query: next }: { query: Record<string, unknown> }) => { route.query = next })
  const app = mountSfc(webFile('pages', 'settings', 'account.vue'), {
    globals: {
      useRoute: () => route, useRouter: () => ({ replace }), useI18n: () => ({ t: (key: string) => key }),
      useHead: () => undefined, useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useAuth: () => ({ user: { value: { email: 'a@b.test', name: 'Ann' } } }),
      useApi: () => ({ $api: { patch: jest.fn() } }),
    },
    components: { ...uiStubs, AccountTwoFactor: { template: '<div />' }, AccountPasskeys: { template: '<div />' }, AccountSessions: { template: '<div />' } },
    alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ changePassword: jest.fn() }), isCurrentPasswordWrong: () => false } },
  })
  const tabs = () => app.find('[data-stub="tabs"]')[0]
  return { app, route, replace, tabs }
}

describe('account section URL', () => {
  test('AC-6: reads a valid section', () => { const p = mount('sessions'); expect(p.tabs().props['model-value']).toBe('sessions'); p.app.unmount() })
  test.each([['bogus'], [['password', 'sessions']], [undefined]])('AC-7: invalid section defaults safely to profile (%p)', section => { const p = mount(section as string | string[] | undefined); expect(p.tabs().props['model-value']).toBe('profile'); p.app.unmount() })
  test('AC-8: selecting a section preserves other query keys and follows route', async () => {
    const p = mount(undefined, 'x')
    ;(p.tabs().props['onUpdate:modelValue'] as (v: string) => void)('password')
    await nextTick()
    expect(p.replace).toHaveBeenCalledWith({ query: { from: 'x', section: 'password' } })
    expect(p.tabs().props['model-value']).toBe('password')
    p.app.unmount()
  })
  test('AC-9: selecting profile removes section and preserves other keys', () => {
    const p = mount('sessions', 'x')
    ;(p.tabs().props['onUpdate:modelValue'] as (v: string) => void)('profile')
    expect(p.replace).toHaveBeenCalledWith({ query: { from: 'x' } })
    p.app.unmount()
  })
  test('AC-12: invalid section leaves query untouched until selection', () => {
    const p = mount(['password', 'sessions'], 'x')
    expect(p.route.query).toEqual({ from: 'x', section: ['password', 'sessions'] })
    expect(p.replace).not.toHaveBeenCalled()
    p.app.unmount()
  })
})
