import { describe, expect, test, jest } from '@jest/globals'
import { defineComponent, h, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, i18nStub, settingsPageCardsStub } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'

const project = { id: 'p1', name: 'Project', slug: 'web', key: 'WEB', webEnabled: true, webSearchBackend: 'tavily', webSearchBaseUrl: null, recommendedProfiles: ['native'] }
describe('settings dispatch card mount', () => {
  test('AC-14: renders dispatch and web cards with the loaded project', () => {
    let dispatchProject: unknown
    let webProject: unknown
    const dispatch = defineComponent({ props: { project: { type: Object, required: true } }, emits: ['saved'], setup(props) { dispatchProject = props.project; return () => h('x-dispatch-card', { 'data-testid': 'dispatch-card' }) } })
    const web = defineComponent({ props: { project: { type: Object, required: true } }, setup(props) { webProject = props.project; return () => h('x-web-card', { 'data-testid': 'web-card' }) } })
    const app = mountSfc(webFile('pages', '[project]', 'settings.vue'), { components: { ...uiStubs }, alias: { ...settingsPageCardsStub, '~/components/SettingsWebCard.vue': { __esModule: true, default: web }, '~/components/SettingsDispatchCard.vue': { __esModule: true, default: dispatch } }, globals: { useApi: () => ({ $api: { get: jest.fn(async () => project) } }), useI18n: () => i18nStub(), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useProjectPermissions: () => projectPermissionsStub([]), useRoute: () => ({ params: { project: 'web' }, query: {} }), useRouter: () => ({ replace: async () => undefined }), useAsyncData: (key: string) => ({ data: ref(key === 'project-web' ? project : null), pending: ref(false), error: ref(null), refresh: jest.fn(async () => undefined) }) } })
    expect(app.one('[data-testid="dispatch-card"]')).toBeDefined(); expect(app.one('[data-testid="web-card"]')).toBeDefined(); expect(dispatchProject).toMatchObject(project); expect(webProject).toMatchObject(project); app.unmount()
  })
  test('AC-15: dispatch card saved refreshes project data', async () => {
    const refreshProject = jest.fn(async () => undefined)
    const dispatch = defineComponent({ props: { project: { type: Object, required: true } }, emits: ['saved'], setup(_props, { emit }) { return () => h('button', { 'data-testid': 'dispatch-card', onClick: () => emit('saved') }) } })
    const web = defineComponent({ props: { project: { type: Object, required: true } }, setup: () => () => h('x-web-card') })
    const app = mountSfc(webFile('pages', '[project]', 'settings.vue'), { components: { ...uiStubs }, alias: { ...settingsPageCardsStub, '~/components/SettingsWebCard.vue': { __esModule: true, default: web }, '~/components/SettingsDispatchCard.vue': { __esModule: true, default: dispatch } }, globals: { useApi: () => ({ $api: { get: jest.fn(async () => project) } }), useI18n: () => i18nStub(), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useProjectPermissions: () => projectPermissionsStub([]), useRoute: () => ({ params: { project: 'web' }, query: {} }), useRouter: () => ({ replace: async () => undefined }), useAsyncData: (key: string) => ({ data: ref(key === 'project-web' ? project : null), pending: ref(false), error: ref(null), refresh: key === 'project-web' ? refreshProject : jest.fn(async () => undefined) }) } })
    ;(app.one('[data-testid="dispatch-card"]')?.props.onClick as () => void)(); await Promise.resolve(); expect(refreshProject).toHaveBeenCalledTimes(1); app.unmount()
  })
})
