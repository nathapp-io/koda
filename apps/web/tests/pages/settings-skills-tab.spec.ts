import { describe, test, expect, jest, afterEach } from '@jest/globals'
import * as Vue from 'vue'
import { ref, computed, watch, nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, enI18n, toastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'

const settingsPage = webFile('pages', '[project]', 'settings.vue')

/** Records the slug each ProjectSkillsPanel receives, so the test can assert the wiring. */
const panelSpy = jest.fn()
const ProjectSkillsPanelStub = {
  name: 'StubProjectSkillsPanel',
  props: ['slug'],
  setup(props: { slug?: string }) {
    panelSpy(props.slug)
    return () => Vue.h('x-stub-stub', { 'data-stub': 'project-skills-panel', 'data-slug': props.slug ?? '' })
  },
}

/** Records the slug each SettingsKnowledgeCard receives (US-007). */
const knowledgeSpy = jest.fn()
const memoryCardSpy = jest.fn()
const SettingsMemoryCardStub = {
  name: 'StubSettingsMemoryCard',
  props: ['slug'],
  setup(props: { slug?: string }) {
    memoryCardSpy(props.slug)
    return () => Vue.h('x-stub-stub', { 'data-stub': 'memory-card', 'data-slug': props.slug ?? '' })
  },
}
const SettingsKnowledgeCardStub = {
  name: 'StubSettingsKnowledgeCard',
  props: ['slug'],
  setup(props: { slug?: string }) {
    knowledgeSpy(props.slug)
    return () => Vue.h('x-stub-stub', { 'data-stub': 'knowledge-card', 'data-slug': props.slug ?? '' })
  },
}

const inert = (tag: string) => ({
  name: `Inert${tag}`,
  setup: () => () => Vue.h('x-stub-stub', { 'data-stub': tag }),
})

/** Keeps the trigger's `value` on its node, so the test can read the tab order. */
const valueStub = (tag: string) => ({
  name: `Value${tag}`,
  props: ['value'],
  setup(props: { value?: string }, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) {
    return () => Vue.h('x-stub-stub', { ...attrs, 'data-stub': tag, value: props.value }, slots.default?.() as never)
  },
})

function mountSettings() {
  return mountSfc(settingsPage, {
    components: {
      ...uiStubs,
      TabsTrigger: valueStub('tabs-trigger'),
      TabsContent: valueStub('tabs-content'),
      ProjectSkillsPanel: ProjectSkillsPanelStub,
      ProjectMembersPanel: inert('members'),
      ProjectInvitesPanel: inert('invites'),
      SettingsProjectCard: inert('project-card'),
      SettingsVcsCard: inert('vcs-card'),
      SettingsKnowledgeCard: SettingsKnowledgeCardStub,
      SettingsMemoryCard: SettingsMemoryCardStub,
      LoadingState: inert('loading'),
      ErrorState: inert('error'),
    },
    alias: {
      '~/composables/useApi': apiModule,
      '~/components/SettingsSecretsCard.vue': { __esModule: true, default: inert('secrets-card') },
    },
    globals: {
      ref, computed, watch, nextTick,
      useRoute: () => ({ params: { project: 'web' } }), useRouter: () => ({ replace: async () => undefined }),
      useApi: () => ({ $api: { get: jest.fn(async () => ({})) } }),
      useI18n: () => enI18n(),
      useAppToast: () => toastRecorder(),
      // The page gates the thread PR-link switch on `project.update`; this spec asserts other tabs, so it holds no key.
      useProjectPermissions: () => projectPermissionsStub([]),
      useAsyncData: () => ({ data: ref(null), pending: ref(false), error: ref(null), refresh: jest.fn() }),
    },
  })
}

afterEach(() => {
  panelSpy.mockClear()
  knowledgeSpy.mockClear()
  memoryCardSpy.mockClear()
})

describe('settings page skills tab (US-007)', () => {
  test('US-007 AC1 (R3-46): renders the tab triggers in order, General first and Skills before Knowledge', () => {
    const app = mountSettings()

    const triggers = app.find('[data-stub="tabs-trigger"]').map((t) => t.props.value)
    expect(triggers).toEqual(['project', 'members', 'tools', 'automation', 'provider-keys', 'secrets', 'memory', 'vcs', 'skills', 'knowledge'])
    app.unmount()
  })

  test('US-007 AC1: the skills content renders ProjectSkillsPanel receiving the project slug', () => {
    const app = mountSettings()

    const panels = app.find('[data-stub="project-skills-panel"]')
    expect(panels).toHaveLength(1)
    expect(panelSpy).toHaveBeenCalledWith('web')
    expect(panels[0].props['data-slug']).toBe('web')
    app.unmount()
  })

  test('US-007 AC1 (control): the panel sits inside the skills tab content, not the project tab', () => {
    const app = mountSettings()

    const skillsContent = app.find('[data-stub="tabs-content"]').filter((c) => c.props.value === 'skills')
    expect(skillsContent).toHaveLength(1)
    expect(app.find('[data-stub="project-skills-panel"]', skillsContent[0])).toHaveLength(1)

    const projectContent = app.find('[data-stub="tabs-content"]').filter((c) => c.props.value === 'project')
    expect(app.find('[data-stub="project-skills-panel"]', projectContent[0])).toHaveLength(0)
    app.unmount()
  })
})

describe('settings page memory and knowledge settings (US-009)', () => {
  test('AC-7: renders SettingsMemoryCard with the project route slug', () => {
    const app = mountSettings()

    const cards = app.find('[data-stub="memory-card"]')
    expect(cards).toHaveLength(1)
    expect(cards[0].props['data-slug']).toBe('web')
    expect(memoryCardSpy).toHaveBeenCalledWith('web')
    app.unmount()
  })

  test('AC-10: the knowledge tab still renders SettingsKnowledgeCard with the project slug', () => {
    const app = mountSettings()

    const content = app.find('[data-stub="tabs-content"]').filter((c) => c.props.value === 'knowledge')
    expect(content).toHaveLength(1)
    const cards = app.find('[data-stub="knowledge-card"]', content[0])
    expect(cards).toHaveLength(1)
    expect(cards[0].props['data-slug']).toBe('web')
    expect(knowledgeSpy).toHaveBeenCalledWith('web')
    app.unmount()
  })
})

describe('settings page knowledge tab (US-007 AC11)', () => {
  test('AC11: the knowledge content renders SettingsKnowledgeCard with the route slug', () => {
    const app = mountSettings()

    const content = app.find('[data-stub="tabs-content"]').filter((c) => c.props.value === 'knowledge')
    expect(content).toHaveLength(1)
    const cards = app.find('[data-stub="knowledge-card"]', content[0])
    expect(cards).toHaveLength(1)
    expect(cards[0].props['data-slug']).toBe('web')
    expect(knowledgeSpy).toHaveBeenCalledWith('web')
    app.unmount()
  })

  test('AC11 (control): the knowledge card is not inside any other tab', () => {
    const app = mountSettings()

    for (const other of app.find('[data-stub="tabs-content"]').filter((c) => c.props.value !== 'knowledge')) {
      expect(app.find('[data-stub="knowledge-card"]', other)).toHaveLength(0)
    }
    app.unmount()
  })
})
