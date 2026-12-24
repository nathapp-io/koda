import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import type { ThreadDetailDto } from '~/lib/thread-types'

const projectPage = webFile('pages', '[project]', 'threads', '[id].vue')
const workspacePage = webFile('pages', 'threads', '[id]', 'index.vue')
const todoPanel = webFile('components', 'fleet', 'threads', 'ThreadTodoPanel.vue')

const detail = (id: string, todos?: ThreadDetailDto['todos']): ThreadDetailDto => ({
  id, kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null,
  homeProject: { slug: 'acme', name: 'Sandbox' }, title: 'Thread', createdById: 'u1', runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' }, status: 'ACTIVE', archivedAt: null, skills: [],
  maxCostUsd: '5', costUsd: '0', tokens: null, specPath: null, pendingQuestion: null,
  pendingApprovals: [], session: null, lastActivityAt: '', createdAt: '', activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null }, ...(todos === undefined ? {} : { todos }),
})
const todos = (count: number) => ({ source: 'tool' as const, updatedAt: '', items: Array.from({ length: count }, (_, i) => ({ text: `todo ${i}`, status: 'pending' as const })) })
const composer = { props: ['composerState'], template: '<div data-testid="thread-composer" />' }

function mount(which: 'project' | 'workspace', thread: Vue.Ref<ThreadDetailDto | null>) {
  const globals = {
    ...Vue, definePageMeta: () => undefined, useI18n: () => i18nStub(), useRoute: () => ({ params: { id: 't1', project: 'acme' } }),
    useHead: () => undefined, useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
    useAuth: () => ({ user: Vue.ref({ id: 'u1' }) }),
    useThread: () => ({ thread, messages: Vue.ref([]), transcriptLoading: Vue.ref(false), loadFailed: Vue.ref(false), unavailable: Vue.ref(false), loading: Vue.ref(false), reloadThread: jest.fn(), loadThread: jest.fn(), send: jest.fn(), stopTurn: jest.fn(), endSession: jest.fn(), answer: jest.fn(), changeMode: jest.fn(), decideApproval: jest.fn(), raiseCap: jest.fn(), archive: jest.fn(), publish: jest.fn(), plan: jest.fn(), run: jest.fn(), discard: jest.fn(), discardMessage: jest.fn() }),
    useWorkspaceThread: () => ({ thread, messages: Vue.ref([]), transcriptLoading: Vue.ref(false), loadFailed: Vue.ref(false), loading: Vue.ref(false), reloadThread: jest.fn(), loadThread: jest.fn(), send: jest.fn(), stopTurn: jest.fn(), endSession: jest.fn(), answer: jest.fn(), decideApproval: jest.fn(), raiseCap: jest.fn(), archive: jest.fn(), discardMessage: jest.fn() }),
    useThreadHandoffJobs: () => ({ jobs: Vue.ref({}), isHandoffJob: () => false, refreshJob: jest.fn() }), useProjectEvents: () => undefined,
    useThreadFlowStatus: () => ({ status: Vue.ref(null) }), useThreadPanelState: () => ({ collapsed: Vue.ref(false) }), useThreadFlowStatusDriver: () => ({ notifyFleetJob: jest.fn(), notifyResync: jest.fn() }),
    useFleetDispatchOptions: () => ({ runners: Vue.ref([]), load: jest.fn(async () => undefined) }),
    useProjectPermissions: () => ({ permissions: Vue.computed(() => ({ has: () => false, hasOwn: () => false })) }),
    useProjectPermissionsFor: () => ({ permissions: Vue.computed(() => ({ has: () => false, hasOwn: () => false })) }),
    useGlobalPermissions: () => ({ permissions: Vue.computed(() => ({ has: () => false, hasOwn: () => false })) }),
    useProjectRunnerSummaries: () => ({ runners: Vue.ref([]), load: jest.fn(async () => undefined) }),
    useApi: () => ({ $api: { get: jest.fn(async () => ({})), post: jest.fn(async () => ({})), patch: jest.fn(async () => ({})) } }),
  }
  const realPanel = loadSfc(todoPanel, globals)
  const page = which === 'project' ? projectPage : workspacePage
  return mountSfc(page, {
    components: { ...uiStubs, FleetThreadsThreadTodoPanel: realPanel, FleetThreadsThreadComposer: composer, ThreadComposer: composer,
      FleetThreadsThreadHeader: { template: '<div />' }, ThreadHeader: { template: '<div />' },
      FleetThreadsThreadControls: { template: '<div />' }, ThreadControls: { template: '<div />' },
      FleetThreadsThreadKodaToolsNotice: { template: '<div />' }, ThreadKodaToolsNotice: { template: '<div />' },
      FleetThreadsThreadTimeline: { template: '<div />' }, ThreadTimeline: { template: '<div />' },
      FleetThreadsThreadPrStatus: { template: '<div />' }, FleetThreadsThreadStaleBanner: { template: '<div />' },
      FleetThreadsThreadModeControl: { template: '<div />' }, FleetThreadsThreadProjectCodeNotice: { template: '<div />' },
      FleetThreadsThreadActionBar: { template: '<div />' }, FleetThreadsThreadQueuedNotice: { template: '<div />' },
      FleetThreadsThreadApprovalCard: { template: '<div />' }, FleetThreadsThreadFlowsPanel: { template: '<div />' },
      FleetThreadsThreadStartFlow: { template: '<div />' }, FleetThreadsThreadPreApprovalCard: { template: '<div />' } },
    globals: { ...globals, useThread: globals.useThread, useWorkspaceThread: globals.useWorkspaceThread },
  })
}
const index = (app: ReturnType<typeof mountSfc>, selector: string) => {
  const selectors: unknown[] = []
  const walk = (node: { props: Record<string, unknown>; children: unknown[] }): void => {
    if (typeof node.props['data-testid'] === 'string') selectors.push(node.props['data-testid'])
    node.children.forEach(child => walk(child as typeof node))
  }
  walk(app.root)
  return selectors.indexOf(selector)
}

describe('US-005 todo panel page integration', () => {
  test('AC-1 and AC-2: project page renders the real panel before the composer', () => {
    const app = mount('project', Vue.ref(detail('p1', todos(1))))
    expect(app.one('[data-testid="thread-todo-panel"]')).toBeDefined()
    expect(index(app, 'thread-todo-panel')).toBeLessThan(index(app, 'thread-composer'))
    app.unmount()
  })
  test('AC-3: workspace page renders the real panel', () => {
    const app = mount('workspace', Vue.ref(detail('w1', todos(1))))
    expect(app.one('[data-testid="thread-todo-panel"]')).toBeDefined()
    app.unmount()
  })
  test('AC-4: older project detail without todos shows no panel', () => {
    const app = mount('project', Vue.ref(detail('p1')))
    expect(app.one('[data-testid="thread-todo-panel"]')).toBeUndefined()
    app.unmount()
  })
  test('AC-5: a reactive project detail replacement updates the real panel items', async () => {
    const thread = Vue.ref(detail('p1', todos(1)))
    const app = mount('project', thread)
    thread.value = detail('p1', todos(2))
    await Vue.nextTick()
    expect(app.find('[data-testid="thread-todo-item"]')).toHaveLength(2)
    app.unmount()
  })
})
