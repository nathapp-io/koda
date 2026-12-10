import { describe, expect, test, jest } from '@jest/globals'
import { defineComponent, h, ref } from 'vue'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { uiStubs, i18nStub, toastRecorder, settingsPageCardsStub } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'

describe('US-014 project settings web card', () => {
  const project = {
    id: 'p1', name: 'Project', slug: 'web', key: 'WEB',
    webEnabled: true, webSearchBackend: 'tavily', webSearchBaseUrl: null,
  }
  const mountPage = (options: { project?: typeof project | null; error?: unknown; rejectInitial?: boolean } = {}) => {
    const get = jest.fn(async () => project)
    if (options.rejectInitial) get.mockRejectedValueOnce(new Error('load failed'))
    const refresh = jest.fn(async () => { await get('/projects/web') })
    const projectData = ref(options.project === undefined ? project : options.project)
    const projectError = ref(options.error ?? null)
    let asyncDataCalls = 0
    let forwardedProject: Record<string, unknown> | undefined
    const card = defineComponent({
      props: { project: { type: Object, required: true } },
      emits: ['saved'],
      setup(props, { emit }) {
        forwardedProject = props.project as Record<string, unknown>
        return () => h('button', { 'data-testid': 'web-card', onClick: () => emit('saved') })
      },
    })
    const app: Mounted = mountSfc(webFile('pages', '[project]', 'settings.vue'), {
      components: { ...uiStubs },
      alias: { ...settingsPageCardsStub, '~/components/SettingsWebCard.vue': { __esModule: true, default: card } },
      globals: {
        useApi: () => ({ $api: { get } }),
        useI18n: () => i18nStub(), useAppToast: () => toastRecorder(),
        useProjectPermissions: () => projectPermissionsStub([]),
        useRoute: () => ({ params: { project: 'web' }, query: {} }),
        useRouter: () => ({ replace: async () => undefined }),
        useAsyncData: (_key: string, handler: () => Promise<unknown>) => {
          asyncDataCalls += 1
          if (asyncDataCalls === 2) {
            void handler().catch(() => { projectData.value = null; projectError.value = new Error('load failed') })
            return { data: projectData, pending: ref(false), error: projectError, refresh }
          }
          return { data: ref(null), pending: ref(false), error: ref(null), refresh: jest.fn(async () => undefined) }
        },
      },
    })
    return { app, get, refresh, forwardedProject: () => forwardedProject }
  }

  test('AC-1: renders on the project tab after the project loads, between details and danger zone', () => {
    const { app } = mountPage()
    expect(app.one('[data-testid="web-card"]')).toBeDefined()
    const source = require('fs').readFileSync(webFile('pages', '[project]', 'settings.vue'), 'utf8') as string
    const general = source.slice(source.indexOf('<TabsContent value="project"'), source.indexOf('</TabsContent>'))
    expect(general.indexOf('<SettingsProjectCard')).toBeLessThan(general.indexOf('<SettingsWebCard'))
    expect(general.indexOf('<SettingsWebCard')).toBeLessThan(general.indexOf('<SettingsDangerZoneCard'))
    app.unmount()
  })

  test('AC-2: forwards all server-owned web settings from the loaded project', () => {
    const { app, forwardedProject } = mountPage()
    expect(forwardedProject()).toEqual(project)
    expect(forwardedProject()).toMatchObject({ webEnabled: true, webSearchBackend: 'tavily', webSearchBaseUrl: null })
    app.unmount()
  })

  test('AC-3: saved refreshes the project GET for its slug', async () => {
    const { app, get, refresh } = mountPage()
    const initialCalls = get.mock.calls.length
    expect(initialCalls).toBe(1)
    const button = app.one('[data-testid="web-card"]')
    expect(button).toBeDefined()
    await (button?.props.onClick as () => void)()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenLastCalledWith('/projects/web')
    expect(get).toHaveBeenCalledTimes(initialCalls + 1)
    app.unmount()
  })

  test('AC-4: every projects.settings.web key in English exists in Chinese', () => {
    const keys = Object.keys((enLocale as { projects: { settings: { web: Record<string, unknown> } } }).projects.settings.web)
    const zh = (zhLocale as { projects: { settings: { web: Record<string, unknown> } } }).projects.settings.web
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) expect(zh).toHaveProperty(key)
  })

  test('AC-5: an initial project-load rejection renders no web card', async () => {
    const { app } = mountPage({ project: null, rejectInitial: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(app.one('[data-testid="web-card"]')).toBeUndefined()
    const source = require('fs').readFileSync(webFile('pages', '[project]', 'settings.vue'), 'utf8') as string
    expect(source).toMatch(/<SettingsWebCard\s+v-if="projectData"/)
    app.unmount()
  })
})
