import { describe, expect, jest, test } from '@jest/globals'
import { nextTick, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub, uiStubs, settingsPageCardsStub } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

const legacy = { provider: 'github', repoOwner: 'acme', repoName: 'app', syncMode: 'polling' }
function dashboard(answer: unknown, status?: number) {
  const app = mountSfc(webFile('pages', '[project]', 'index.vue'), { components: uiStubs, alias: { '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ start: () => undefined, stop: () => undefined }) }, '~/composables/useApi': apiModule }, globals: {
    useApi: () => ({ $api: { get: jest.fn(async (path: string) => { if (path === '/projects/demo/vcs' && status) throw { response: { status } }; return answer }) } }),
    useI18n: () => i18nStub(), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useRoute: () => ({ params: { project: 'demo' }, query: {} }), useRouter: () => ({ push: jest.fn() }),
    useProjectEvents: jest.fn(), useProjectRef: () => ({ name: ref('Demo'), load: jest.fn(async () => undefined) }),
    useAsyncData: (key: string, fetcher: () => Promise<unknown>) => { const data = ref<unknown>(null); const pending = ref(false); const error = ref<unknown>(null); void fetcher().then(value => { data.value = value }).catch(err => { error.value = err }); return { data, pending, error, refresh: jest.fn() } },
  } })
  return app
}

describe('Project dashboard legacy issue import visibility', () => {
  test('AC-13: no legacy record (404) hides Import issue', async () => { const app = dashboard(null, 404); await new Promise(resolve => setImmediate(resolve)); expect(app.text()).not.toContain('vcs.importIssue.button'); app.unmount() })
  test('AC-14: legacy record shows Import issue', async () => { const app = dashboard(legacy); await new Promise(resolve => setImmediate(resolve)); expect(app.text()).toContain('vcs.importIssue.button'); app.unmount() })
  test('AC-15: 403 and arbitrary failure hide Import issue', async () => { for (const status of [403, 500]) { const app = dashboard(null, status); await new Promise(resolve => setImmediate(resolve)); expect(app.text()).not.toContain('vcs.importIssue.button'); app.unmount() } })
})

describe('Settings VCS legacy connection wiring', () => {
  test('AC-11: fetched legacy connection is passed to SettingsVcsCard', async () => {
    let received: unknown = null
    const Card = { props: ['connection'], setup(props: { connection: unknown }) { return () => { received = props.connection; return null } } }
    let n = 0
    const app = mountSfc(webFile('pages', '[project]', 'settings.vue'), { components: { ...uiStubs, SettingsVcsCard: Card }, alias: { '~/composables/useApi': apiModule, ...settingsPageCardsStub }, globals: {
      useApi: () => ({ $api: { get: jest.fn(async () => legacy) } }), useI18n: () => i18nStub(), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useProjectPermissions: () => ({ permissions: ref({ has: () => true }) }), useRoute: () => ({ params: { project: 'demo' }, query: { tab: 'vcs' } }), useRouter: () => ({ replace: jest.fn() }),
      useAsyncData: (_key: string, fetcher: () => Promise<unknown>) => { n++; const data = ref<unknown>(null); const pending = ref(false); const error = ref<unknown>(null); if (n === 1) void fetcher().then(value => { data.value = value }); else data.value = { id: 'p', name: 'Demo', slug: 'demo', key: 'D' }; return { data, pending, error, refresh: jest.fn() } },
    } })
    await new Promise(resolve => setImmediate(resolve)); await nextTick(); expect(received).toEqual(legacy); app.unmount()
  })
  test('AC-12: settings page has no webhook secret panel', async () => {
    const app = mountSfc(webFile('pages', '[project]', 'settings.vue'), { components: uiStubs, alias: { '~/composables/useApi': apiModule, ...settingsPageCardsStub }, globals: {
      useApi: () => ({ $api: { get: jest.fn(async () => null) } }), useI18n: () => i18nStub(), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useProjectPermissions: () => ({ permissions: ref({ has: () => true }) }),
      useRoute: () => ({ params: { project: 'demo' }, query: {} }), useRouter: () => ({ replace: jest.fn() }), useAsyncData: () => ({ data: ref(null), pending: ref(false), error: ref(null), refresh: jest.fn() }),
    } }); expect(app.find('[data-testid="webhook-secret"]')).toHaveLength(0); app.unmount()
  })
})
