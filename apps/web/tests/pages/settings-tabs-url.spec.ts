import { describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub, settingsPageCardsStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

/** R3-46: the open settings tab follows `?tab=` and a tab change replaces only that query value. */
function mountPage(query: Record<string, string>, projectState: { error?: unknown } = {}) {
  const replace = jest.fn(async () => undefined)
  let call = 0
  const project = { id: 'p1', name: 'Web', slug: 'web', key: 'WEB' }
  const app = mountSfc(webFile('pages', '[project]', 'settings.vue'), {
    components: {
      ...uiStubs,
      SettingsProjectCard: uiStubs.Button, ProjectMembersPanel: uiStubs.Button, ProjectInvitesPanel: uiStubs.Button,
      SettingsProviderKeysCard: uiStubs.Button, SettingsMemoryCard: uiStubs.Button, SettingsVcsCard: uiStubs.Button,
      ProjectSkillsPanel: uiStubs.Button, SettingsKnowledgeCard: uiStubs.Button,
    },
    alias: { '~/composables/useApi': apiModule, ...settingsPageCardsStub },
    globals: {
      useApi: () => ({ $api: { get: jest.fn(async () => project) } }),
      useI18n: () => i18nStub(), useAppToast: () => toastRecorder(),
      useRoute: () => ({ params: { project: 'web' }, query }),
      useRouter: () => ({ replace }),
      // First call: the VCS connection; second: the project.
      useAsyncData: () => {
        call += 1
        if (call === 1) return { data: ref(null), pending: ref(false), error: ref(null), refresh: jest.fn() }
        return { data: ref(projectState.error ? null : project), pending: ref(false), error: ref(projectState.error ?? null), refresh: jest.fn() }
      },
    },
  })
  return { app, replace }
}

const tabs = (app: ReturnType<typeof mountSfc>) => app.one('[data-stub="tabs"]')
/** The stub keeps the listener under whichever name the compiler emitted for `@update:model-value`. */
const onTabUpdate = (app: ReturnType<typeof mountSfc>): unknown => {
  const props = tabs(app)?.props ?? {}
  return props['onUpdate:modelValue'] ?? props['onUpdate:model-value']
}

describe('settings tab in the URL (R3-46)', () => {
  test('?tab=members opens the Members tab', () => {
    const { app } = mountPage({ tab: 'members' })
    const props = tabs(app)?.props ?? {}
    expect(props.modelValue ?? props['model-value']).toBe('members')
    app.unmount()
  })

  test('choosing a tab replaces only the tab value, keeping other query values', () => {
    const { app, replace } = mountPage({ tab: 'members', x: '1' })
    ;(onTabUpdate(app) as (value: string) => void)('memory')
    expect(replace).toHaveBeenCalledWith({ query: { x: '1', tab: 'memory' } })
    app.unmount()
  })

  test('choosing General drops the tab value from the URL', () => {
    const { app, replace } = mountPage({ tab: 'members', x: '1' })
    ;(onTabUpdate(app) as (value: string) => void)('project')
    expect(replace).toHaveBeenCalledWith({ query: { x: '1', tab: undefined } })
    app.unmount()
  })

  test('a failed project load shows an error on the Members tab too, not an empty panel', () => {
    const { app } = mountPage({ tab: 'members' }, { error: new Error('boom') })
    const members = app.find('[data-stub="tabs-content"]').find((node) => node.props.value === 'members')
    expect(members).toBeDefined()
    expect(members && app.find('[data-stub="error-state"]', members)).toHaveLength(1)
    app.unmount()
  })
})
