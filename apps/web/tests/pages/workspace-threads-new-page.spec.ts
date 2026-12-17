import { offeredModels, pickBackend } from '../helpers/thread-picker'
import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { defineComponent, h } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile, loadSfc } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, i18nStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import { useFleetDispatchOptions } from '~/composables/useFleetDispatchOptions'
import { useProjectRunnerSummaries } from '~/composables/useProjectRunnerSummaries'
import { globalPermissionsStub } from '../helpers/permission-nav'
import type { FleetRunnerSummary } from '~/lib/fleet-types'

/**
 * US-005 AC-6..AC-11: pages/threads/new.vue — the personal (workspace) thread create form.
 *
 * The page is not project-scoped: it lists the caller's projects to pick a home project, and reads
 * the runner summaries of that project (or of the first listed one while Automatic is selected)
 * through the real `useProjectRunnerSummaries`. `$api` is stubbed, so the assertions are on the
 * requests and the POST body the page really produces.
 */
const pageFile = webFile('components', 'fleet', 'threads', 'WorkspaceThreadForm.vue')

const project = (slug: string, name: string, id = 1) => ({ id, slug, name })
const defaultProjects = [project('web', 'Web', 1), project('api', 'API', 2)]

/** A runner summary; WORKSPACE models come only from online, enabled runners advertising it. */
const runner = (over: Partial<FleetRunnerSummary> & { id: string }): FleetRunnerSummary => ({
  name: over.id,
  os: 'linux',
  arch: 'x64',
  labels: [],
  enabled: true,
  online: true,
  profiles: [],
  threadBackends: { native: [], acp: [] },
  projectThreads: false,
  workspaceThreads: true,
  ...over,
})

const native = (models: string[]): { native: string[]; acp: string[] } => ({ native: models, acp: [] })

// ── stubs (the create-user-dialog pattern: real vee-validate, real page, fake DOM) ─────────────

const FormField = defineComponent({
  name: 'TestFormField',
  props: { name: { type: String, required: true } },
  setup(props, { attrs, slots }) {
    const { value, handleChange, handleBlur } = useField<string>(() => props.name)
    return () => h('div', { ...attrs, 'data-field': props.name }, slots.default?.({ componentField: {
      modelValue: value.value,
      'onUpdate:modelValue': handleChange,
      onBlur: handleBlur,
    } }))
  },
})

const Input = defineComponent({
  name: 'TestInput',
  props: { modelValue: [String, Number] },
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () => h('input', { ...attrs, value: props.modelValue, onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value) })
  },
})

const { FleetNativeSelect: _fleetNativeStub, ...stubs } = uiStubs
const backendPicker = loadSfc(webFile('components', 'fleet', 'threads', 'BackendPicker.vue'), { useI18n: () => i18nStub() })

const g = globalThis as Record<string, unknown>

interface PageOver {
  projects?: unknown[]
  runners?: FleetRunnerSummary[]
  post?: jest.Mock
  postRaw?: jest.Mock
  projectsFail?: boolean
  noDefaultHome?: boolean
  readRunners?: (path: string) => Promise<{ records: FleetRunnerSummary[] }>
  /** Mirrors production `useApi()`: it reads i18n state, so it only works with a component instance. */
  setupOnlyApi?: boolean
  /** The global (no project) keys the caller holds; the Re-check gate reads `fleet.runner.update` there. */
  globalKeys?: string[]
  /** Mount with the real English copy instead of the key-echo stub (copy assertions). */
  englishCopy?: boolean
}

function mountPage(over: PageOver = {}) {
  const paths: string[] = []
  const get = jest.fn(async (path: string) => {
    paths.push(path)
    if (path === '/threads/default-home' && over.noDefaultHome) throw new ApiError(409, 'Choose a hosting project.', undefined, 409)
    if (path === '/threads/default-home') return (over.projects ?? defaultProjects)[0] ?? null
    if (path === '/projects') {
      if (over.projectsFail === true) throw new ApiError(500, 'projects unavailable')
      return over.projects ?? defaultProjects
    }
    if (path.endsWith('/fleet/runners')) return over.readRunners?.(path) ?? { records: over.runners ?? [], hasNext: false }
    if (path.endsWith('/fleet/repos')) return { records: [], hasNext: false }
    return {}
  })
  const post = over.post ?? jest.fn(async () => ({ id: 'th9' }))
  const postRaw = over.postRaw ?? jest.fn(async () => ({ id: 'image-1' }))
  const nav = jest.fn(async () => undefined)
  // One recorder for the whole mount: the page reports a first message that did not go out through it
  // (`fleet.threads.new.firstMessageFailed`), and the test reads what an admin would have been told.
  const toast = toastRecorder()
  const api = over.setupOnlyApi === true
    // The real `useApi()` ends in `useI18n()`, which throws outside a component instance: after the
    // `await $api.get('/projects')` in `onMounted` there is none left. B1's regression is exactly a
    // page that builds an API-dependent composable there, so this guard reproduces it.
    ? () => {
        if (Vue.getCurrentInstance() === null) throw new Error('useApi() was called outside setup')
        return { $api: { get, post, postRaw } }
      }
    : () => ({ $api: { get, post, postRaw } })
  g.useApi = api
  const app = mountSfc(pageFile, {
    components: { ...stubs, FormField, Input, FleetThreadsBackendPicker: backendPicker },
    fleetComponents: ['FleetNativeSelect'],
    alias: { '~/composables/useApi': apiModule },
    globals: {
      definePageMeta: () => undefined,
      useI18n: () => (over.englishCopy === true ? enI18n() : i18nStub()),
      // US-009: `useAgentRecheck` calls `useAppToast()` at setup, and the Re-check gate reads the
      // global `fleet.runner.update` key through `useGlobalPermissions()`. R3-23: the page itself
      // reports a failed first message through the same toast.
      useAppToast: () => toast,
      useGlobalPermissions: () => globalPermissionsStub(over.globalKeys ?? []),
      useApi: api,
      useRoute: () => ({ params: {}, query: {} }),
      navigateTo: nav,
      useFleetDispatchOptions,
      useProjectRunnerSummaries,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  return { app, get, post, nav, paths, toast, settle }
}

// ── tree helpers ─────────────────────────────────────────────────────────────────────────────

const must = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`missing ${what}`)
  return value
}

const optionValues = (app: Mounted, select: FakeNode): string[] =>
  app.find('option', select).map((option) => String(option.props.value))

/** The labelled field control, inside the FormField the test stub marks with `data-field`. */
const fieldIn = (app: Mounted, field: string): FakeNode | undefined => app.one(`[data-field="${field}"]`)

const selectIn = (app: Mounted, field: string): FakeNode | undefined => {
  const div = fieldIn(app, field)
  return div ? app.find('select', div)[0] : undefined
}

const inputIn = (app: Mounted, field: string): FakeNode | undefined => {
  const div = fieldIn(app, field)
  return div ? app.find('input', div)[0] : undefined
}

/** Drives the home project select like a native change event. */
const pickHomeProject = (app: Mounted, value: string): void => {
  const select = must(selectIn(app, 'homeProject'), 'home project select')
  ;(select.props.onChange as (e: unknown) => void)({ target: { value } })
}

const typeInto = (app: Mounted, field: string, value: string): void => {
  const input = must(inputIn(app, field), `${field} input`)
  ;(input.props.onInput as (e: unknown) => void)({ target: { value } })
}

async function submit(app: Mounted): Promise<void> {
  await Vue.nextTick()
  const form = must(app.one('form'), 'workspace thread create form')
  await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
}

afterEach(() => {
  delete g.useApi
})

describe('US-005 AC-6..AC-11: pages/threads/new.vue', () => {
  const expectAccessibleField = async (field: string, id: string, labelText: string): Promise<void> => {
    const m = mountPage()
    await m.settle()
    const control = selectIn(m.app, field) ?? inputIn(m.app, field)
    expect(control?.props.id).toBe(id)
    const labels = m.app.find('[data-stub="form-label"]').filter((label) => m.app.textOf(label).includes(labelText))
    expect(labels).toHaveLength(1)
    expect(labels[0]?.props.for).toBe(id)
    m.app.unmount()
  }

  test('US-008 AC-3: the home project select has its matching label', async () => {
    await expectAccessibleField('homeProject', 'thread-new-home-project', 'fleet.threads.workspace.homeProject')
  })

  test('US-008 AC-4: the title input has its matching label', async () => {
    await expectAccessibleField('title', 'thread-new-title', 'fleet.threads.new.threadTitle')
  })

  test('US-008 AC-5: the cap input has its matching label', async () => {
    await expectAccessibleField('maxCostUsd', 'thread-new-cap', 'fleet.threads.new.maxCost')
  })
  test('US-004 AC-8: Automatic hint appears only while home project is Automatic', async () => {
    const m = mountPage()
    await m.settle()

    expect(m.app.text()).toContain('fleet.threads.workspace.homeProjectAutoHint')
    pickHomeProject(m.app, 'web')
    await Vue.nextTick()
    expect(m.app.text()).not.toContain('fleet.threads.workspace.homeProjectAutoHint')
    m.app.unmount()
  })

  test('US-004 AC-9: rejected Automatic create shows API message and does not navigate', async () => {
    const message = 'No project you are a member of has a repository, so Automatic cannot pick a home project. Choose one.'
    const post = jest.fn(async () => { throw new ApiError(409, message) })
    const m = mountPage({ runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })], post })
    await m.settle()
    typeInto(m.app, 'title', 't')
    await submit(m.app)

    expect(m.app.textOf(must(m.app.one('[role="alert"]'), 'submit error alert'))).toBe(message)
    expect(m.nav).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('US-004 AC-11: rejected explicit home create shows API message in existing alert', async () => {
    const message = 'The chosen home project has no repository. Choose a project that has one.'
    const post = jest.fn(async () => { throw new ApiError(409, message) })
    const m = mountPage({ runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })], post })
    await m.settle()
    pickHomeProject(m.app, 'web')
    await m.settle()
    typeInto(m.app, 'title', 't')
    await submit(m.app)

    expect(m.app.textOf(must(m.app.one('[role="alert"]'), 'submit error alert'))).toBe(message)
    expect(m.nav).not.toHaveBeenCalled()
    m.app.unmount()
  })
  test('AC-6: the home project select offers Automatic first, then one option per project', async () => {
    const m = mountPage()
    await m.settle()

    const select = must(selectIn(m.app, 'homeProject'), 'home project select')
    expect(optionValues(m.app, select)).toEqual(['', 'web', 'api'])
    const options = m.app.find('option', select)
    expect(m.app.textOf(must(options[0], 'automatic option'))).toBe('fleet.threads.workspace.homeAutomatic')
    expect(m.app.textOf(must(options[1], 'first project option'))).toBe('Web')
    expect(m.app.textOf(must(options[2], 'second project option'))).toBe('API')
    m.app.unmount()
  })

  test('a missing automatic home asks once for a project and waits for a manual selection', async () => {
    const m = mountPage({ noDefaultHome: true, runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })] })
    await m.settle()
    expect(m.paths.some(path => path.endsWith('/fleet/runners'))).toBe(false)
    expect(m.app.text()).toContain('Choose a hosting project.')
    expect(m.app.text()).not.toContain('fleet.threads.start.noHost')
    expect(m.app.text()).not.toContain('fleet.threads.new.noBackend')
    expect(m.app.one('[data-testid="thread-new-picker"]')).toBeFalsy()
    await submit(m.app)
    expect(m.post).not.toHaveBeenCalled()

    pickHomeProject(m.app, 'api')
    await m.settle()
    expect(m.paths).toContain('/projects/api/fleet/runners')
    expect(offeredModels(m.app)).toEqual(['', 'm1'])
    expect(m.app.text()).not.toContain('Choose a hosting project.')

    pickHomeProject(m.app, '')
    await m.settle()
    expect(m.app.text()).toContain('Choose a hosting project.')
    expect(m.app.text()).not.toContain('fleet.threads.new.noBackend')
    m.app.unmount()
  })

  test('runner warnings require a completed read for the current hosting project', async () => {
    let resolve!: (result: { records: FleetRunnerSummary[] }) => void
    const first = new Promise<{ records: FleetRunnerSummary[] }>(done => { resolve = done })
    const m = mountPage({ readRunners: path => path.includes('/web/') ? first : Promise.resolve({ records: [] }) })
    await m.settle()
    expect(m.app.text()).not.toContain('fleet.threads.new.noBackend')
    pickHomeProject(m.app, 'api')
    await m.settle()
    expect(m.app.text()).toContain('fleet.threads.new.noBackend')
    resolve({ records: [runner({ id: 'old', threadBackends: native(['stale']) })] })
    await m.settle()
    expect(offeredModels(m.app)).toEqual([])
    expect(m.app.text()).toContain('fleet.threads.new.noBackend')
    m.app.unmount()
  })

  test('US-011 AC-6: a failed runner load offers Retry using common.retry', async () => {
    const m = mountPage({ readRunners: async () => { throw new ApiError(500, 'Runner lookup failed') }, englishCopy: true })
    await m.settle()

    const retry = m.app.find('[data-testid="workspace-runner-retry"]')[0]
    expect(retry).toBeDefined()
    expect(m.app.textOf(must(retry, 'runner retry button'))).toBe(enI18n().t('common.retry'))
    expect(retry.props.type).toBe('button')
    m.app.unmount()
  })

  test('US-011 AC-7..9: Retry reloads the current host and handles repeated failure and success', async () => {
    let attempt = 0
    const readRunners = jest.fn(async () => {
      attempt += 1
      if (attempt < 3) throw new ApiError(500, 'Runner lookup failed')
      return { records: [runner({ id: 'rn1', threadBackends: native(['m1']) })] }
    })
    const m = mountPage({ readRunners })
    await m.settle()

    const retry = (): FakeNode => must(m.app.find('[data-testid="workspace-runner-retry"]')[0], 'runner retry button')
    expect(m.app.one('[role="alert"]')).toBeDefined()
    await (retry().props.onClick as () => Promise<void>)()
    await m.settle()
    expect(readRunners).toHaveBeenCalledTimes(2)
    expect(m.paths.filter(path => path.endsWith('/fleet/runners'))).toEqual(['/projects/web/fleet/runners', '/projects/web/fleet/runners'])
    expect(m.app.one('[role="alert"]')).toBeDefined()
    expect(retry()).toBeDefined()

    await (retry().props.onClick as () => Promise<void>)()
    await m.settle()
    expect(readRunners).toHaveBeenCalledTimes(3)
    expect(m.app.one('[role="alert"]')).toBeUndefined()
    expect(offeredModels(m.app)).toEqual(['', 'm1'])
    m.app.unmount()
  })

  test('US-011 AC-10: an old Retry success cannot replace the newly selected host runner state', async () => {
    let resolveRetry!: (value: { records: FleetRunnerSummary[] }) => void
    let webCalls = 0
    const m = mountPage({ readRunners: path => {
      if (path.includes('/api/')) return Promise.resolve({ records: [runner({ id: 'api', threadBackends: native(['new-model']) })] })
      webCalls += 1
      if (webCalls === 1) return Promise.reject(new ApiError(500, 'initial failure'))
      return new Promise(resolve => { resolveRetry = resolve })
    } })
    await m.settle()
    const retry = must(m.app.find('[data-testid="workspace-runner-retry"]')[0], 'runner retry button')
    const pending = (retry.props.onClick as () => Promise<void>)()
    await Vue.nextTick()
    pickHomeProject(m.app, 'api')
    await m.settle()
    expect(offeredModels(m.app)).toEqual(['', 'new-model'])
    resolveRetry({ records: [runner({ id: 'old', threadBackends: native(['stale-model']) })] })
    await pending
    await m.settle()

    expect(offeredModels(m.app)).toEqual(['', 'new-model'])
    expect(m.app.text()).not.toContain('initial failure')
    m.app.unmount()
  })

  test('a failed runner request shows the load error instead of an availability warning', async () => {
    const m = mountPage({ readRunners: async () => { throw new ApiError(500, 'Runner lookup failed') } })
    await m.settle()
    expect(m.app.text()).toContain('Runner lookup failed')
    expect(m.app.text()).not.toContain('fleet.threads.new.noBackend')
    m.app.unmount()
  })

  test('AC-7: with Automatic selected the runner summaries come from the first listed project', async () => {
    const m = mountPage({ runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })] })
    await m.settle()

    expect(m.paths).toContain('/projects/web/fleet/runners')
    expect(m.paths).not.toContain('/projects/api/fleet/runners')
    m.app.unmount()
  })

  test('AC-7 (edge): picking a home project reads that project’s runner summaries', async () => {
    const m = mountPage({ runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })] })
    await m.settle()

    pickHomeProject(m.app, 'api')
    await m.settle()

    expect(m.paths).toContain('/projects/api/fleet/runners')
    m.app.unmount()
  })

  test('AC-8: only models of online, enabled runners advertising workspaceThreads are offered', async () => {
    const m = mountPage({
      runners: [
        runner({ id: 'online', threadBackends: native(['m1', 'm2']) }),
        runner({ id: 'offline', online: false, threadBackends: native(['m3']) }),
        runner({ id: 'disabled', enabled: false, threadBackends: native(['m4']) }),
        runner({ id: 'repo-only', workspaceThreads: false, threadBackends: native(['m5']) }),
        runner({ id: 'acp-only', threadBackends: { native: [], acp: ['m6'] } }),
      ],
    })
    await m.settle()

    expect(offeredModels(m.app)).toEqual(['', 'm1', 'm2'])
    m.app.unmount()
  })

  test('AC-9: submitting with Automatic pins the previewed homeProject and opens the new thread', async () => {
    const m = mountPage({ runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })] })
    await m.settle()

    typeInto(m.app, 'title', 't')
    await submit(m.app)

    // thread-responsive-layout US-003: the untouched cap is 10.
    expect(m.post).toHaveBeenCalledWith('/threads', { title: 't', homeProject: 'web', maxCostUsd: 10, backend: { kind: 'native' } })
    expect(m.nav).toHaveBeenCalledWith('/threads/th9')
    m.app.unmount()
  })

  test('AC-10: submitting with home project web posts a body whose homeProject is web', async () => {
    const m = mountPage({ runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })] })
    await m.settle()

    pickHomeProject(m.app, 'web')
    await m.settle()
    typeInto(m.app, 'title', 't')
    await submit(m.app)

    expect(m.post).toHaveBeenCalledWith('/threads', {
      title: 't',
      // thread-responsive-layout US-003: the untouched cap is 10.
      maxCostUsd: 10,
      backend: { kind: 'native' },
      homeProject: 'web',
    })
    m.app.unmount()
  })

  test('AC-11: a 403 threads.homeProjectAccess shows the API message and does not navigate', async () => {
    const post = jest.fn(async () => { throw new ApiError(403, 'threads.homeProjectAccess') })
    const m = mountPage({ runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })], post })
    await m.settle()

    pickHomeProject(m.app, 'api')
    await m.settle()
    typeInto(m.app, 'title', 't')
    await submit(m.app)

    expect(m.app.text()).toContain('threads.homeProjectAccess')
    expect(m.nav).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('AC-6 (edge): with no projects listed no runner summaries load and no model is offered', async () => {
    const m = mountPage({ projects: [], runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })] })
    await m.settle()

    const select = must(selectIn(m.app, 'homeProject'), 'home project select')
    expect(optionValues(m.app, select)).toEqual([''])
    expect(m.paths.filter(path => path.endsWith('/fleet/runners'))).toEqual([])
    expect(offeredModels(m.app)).toEqual([])
    m.app.unmount()
  })

  test('AC-7 (B1): the runner read still works when useApi() is only usable during setup', async () => {
    // The page reads the project list first and the runner summaries afterwards. A composable built
    // in that second step calls useApi() without a component instance, which throws in production
    // (useI18n) and leaves the form with no model to pick. Building it in setup keeps it working.
    const m = mountPage({
      runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })],
      setupOnlyApi: true,
    })
    await m.settle()

    expect(m.paths).toContain('/projects/web/fleet/runners')
    expect(offeredModels(m.app)).toEqual(['', 'm1'])
    m.app.unmount()
  })

  test('AC-7 (B1, edge): picking another home project still reads runners with useApi() confined to setup', async () => {
    const m = mountPage({
      runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })],
      setupOnlyApi: true,
    })
    await m.settle()

    pickHomeProject(m.app, 'api')
    await m.settle()

    expect(m.paths).toContain('/projects/api/fleet/runners')
    expect(offeredModels(m.app)).toEqual(['', 'm1'])
    m.app.unmount()
  })
})

// ── US-011: the agent select on the personal (workspace) form ───────────────────────────────────

/** One ACP discovery offer (runner-summary.dto.ts `ThreadAcpOffer`). */
const acpOffer = (agent: string, over: Record<string, unknown> = {}) => ({
  agent, launchable: true, loggedIn: true, models: [], efforts: [], ...over,
})

/** A runner summary that can also start Cursor, which is what the workspace form must offer. */
const cursorRunner = (over: Partial<FleetRunnerSummary> = {}): FleetRunnerSummary => runner({
  id: 'rn-cursor',
  threadBackends: {
    native: ['m1'],
    acp: ['cursor'],
    acpOffers: [acpOffer('cursor', { models: ['cursor-small', 'cursor-large'] })],
  },
  ...over,
})

describe('US-011 AC-11: the workspace form posts the chosen agent and never a mode', () => {
  test('AC-11: submitting with Cursor posts an acp backend with agent cursor and no mode', async () => {
    const m = mountPage({ runners: [cursorRunner()] })
    await m.settle()

    await pickBackend(m.app, { agent: 'cursor', model: 'cursor-large' })
    await m.settle()
    typeInto(m.app, 'title', 't')
    await submit(m.app)

    expect(m.post).toHaveBeenCalledTimes(1)
    const [path, body] = m.post.mock.calls[0] as [string, { backend: unknown; mode?: unknown }]
    expect(path).toBe('/threads')
    expect(body.backend).toEqual({ kind: 'acp', agent: 'cursor', model: 'cursor-large' })
    // A WORKSPACE thread has no worktree or publish: it stays `read`, and the body says nothing about it.
    expect(body).not.toHaveProperty('mode')
    m.app.unmount()
  })

  // F2: the same rule on the personal form — a ready agent with no advertised model still submits.
  test('F2: a model-less ready Cursor submits an acp backend with no model', async () => {
    const modeless: FleetRunnerSummary = runner({
      id: 'rn-modeless',
      threadBackends: {
        native: [],
        acp: ['cursor'],
        acpOffers: [acpOffer('cursor', { models: [] })],
      },
    })
    const m = mountPage({ runners: [modeless] })
    await m.settle()

    // Create must be usable: a ready agent needs no model id.
    expect(must(m.app.find('[data-stub="button"]').find((button) => button.props.type === 'submit'), 'submit button').props.disabled)
      .toBe(false)

    typeInto(m.app, 'title', 't')
    await submit(m.app)

    expect(m.post).toHaveBeenCalledTimes(1)
    const [, body] = m.post.mock.calls[0] as [string, { backend: unknown; mode?: unknown }]
    expect(body.backend).toEqual({ kind: 'acp', agent: 'cursor' })
    expect(body).not.toHaveProperty('mode')
    m.app.unmount()
  })

  test('AC-11 (edge): the workspace form offers no mode select at all', async () => {
    const m = mountPage({ runners: [cursorRunner()] })
    await m.settle()

    expect(m.app.one('[data-testid="thread-new-mode"]')).toBeUndefined()
    expect(m.app.text()).not.toContain('fleet.threads.new.mode.label')
    m.app.unmount()
  })

  test('AC-11 (edge): picking Cursor lists Cursor’s own models', async () => {
    const m = mountPage({ runners: [cursorRunner()] })
    await m.settle()

    expect(offeredModels(m.app)).toEqual(['', 'm1'])

    await pickBackend(m.app, { agent: 'cursor', model: 'cursor-large' })
    await m.settle()

    // The picker sorts an agent's models, like the native list it replaced, and leads with the empty
    // entry that means "the agent's own default" (F2).
    expect(offeredModels(m.app)).toEqual(['', 'cursor-large', 'cursor-small'])
    m.app.unmount()
  })
})

// ── US-009: the readiness notice on the personal (workspace) form ───────────────────────────────

const T0 = '2026-11-22T02:00:00.000Z'

/**
 * AC-11 fixture: an online WORKSPACE runner with native m1, whose codex is launchable but has no
 * confirmed login after a probe that timed out at T0.
 */
const codexTimeoutRunner = (): FleetRunnerSummary => runner({
  id: 'r1',
  threadBackends: {
    native: ['m1'],
    acp: [],
    acpOffers: [acpOffer('codex', {
      launchable: true,
      loggedIn: null,
      checkedAt: T0,
      lastError: { code: 'timeout', at: T0 },
    })],
  } as FleetRunnerSummary['threadBackends'],
})

describe('US-009 AC-11: agent readiness on pages/threads/new.vue', () => {
  test('AC-11: renders the codex timeout notice and no Re-check button without fleet.runner.update', async () => {
    const m = mountPage({ runners: [codexTimeoutRunner()], englishCopy: true })
    await m.settle()

    const notice = must(m.app.one('[data-testid="agent-readiness-codex"]'), 'codex readiness notice')
    expect(m.app.textOf(notice)).toContain(enI18n().t('fleet.threads.new.agent.probe.timeout'))
    expect(m.app.one('[data-testid="agent-recheck-codex"]')).toBeUndefined()
    m.app.unmount()
  })
})

// ── R3-23 (US-010): the optional first message on the personal form ─────────────────────────────

/** A runner that offers native m1, so Create is enabled and the form can submit. */
const readyRunner = (): FleetRunnerSummary => runner({ id: 'rn1', threadBackends: native(['m1']) })

/** Types into the first-message textarea the way the FormField binding does (`update:modelValue`). */
function typeFirstMessage(app: Mounted, value: string): void {
  const textarea = must(app.one('[data-testid="thread-new-first-message"]'), 'first message textarea')
  ;(textarea.props['onUpdate:modelValue'] as (next: string) => void)(value)
}

/** A `$api.post` that answers the create with a thread id and the message with a sent message. */
function createThenMessage(): jest.Mock {
  return jest.fn(async (path: string) => (path.endsWith('/messages') ? { message: { id: 'm1' } } : { id: 't9' }))
}

describe('US-010 AC-6..AC-10: the workspace new-thread form takes an optional first message', () => {
  test('AC-6: the form renders an optional first-message textarea with its own label', async () => {
    const m = mountPage({ runners: [readyRunner()] })
    await m.settle()

    const field = must(fieldIn(m.app, 'firstMessage'), 'first message field')
    const textarea = must(m.app.find('[data-stub="textarea"]', field)[0], 'first message textarea')
    expect(textarea.props.id).toBe('thread-new-first-message')
    expect(textarea.props['data-testid']).toBe('thread-new-first-message')
    // Optional: the label is the plain one, with no required marker.
    const labels = m.app.find('[data-stub="form-label"]').filter(label => label.props.for === 'thread-new-first-message')
    expect(labels).toHaveLength(1)
    expect(m.app.textOf(must(labels[0], 'first message label'))).toBe('fleet.threads.new.firstMessage')
    m.app.unmount()
  })

  test('AC-7: with first message hello, a create answering { id: t9 } posts it to /threads/t9/messages', async () => {
    const post = createThenMessage()
    const m = mountPage({ runners: [readyRunner()], post })
    await m.settle()

    typeInto(m.app, 'title', 't')
    typeFirstMessage(m.app, 'hello')
    await submit(m.app)
    await m.settle()

    expect(post.mock.calls.map(call => call[0])).toEqual(['/threads', '/threads/t9/messages'])
    expect(post.mock.calls[1][1]).toMatchObject({ text: 'hello' })
    expect(m.nav).toHaveBeenCalledWith('/threads/t9')
    m.app.unmount()
  })

  test('AC-7 (edge): the create body itself never carries the first message', async () => {
    const post = createThenMessage()
    const m = mountPage({ runners: [readyRunner()], post })
    await m.settle()

    typeInto(m.app, 'title', 't')
    typeFirstMessage(m.app, 'hello')
    await submit(m.app)
    await m.settle()

    expect(post.mock.calls[0][0]).toBe('/threads')
    expect(post.mock.calls[0][1]).not.toHaveProperty('firstMessage')
    m.app.unmount()
  })

  test('AC-5: workspace new-thread uploads at /thread-images and posts image-only first message', async () => {
    const post = createThenMessage()
    const postRaw = jest.fn(async () => ({ id: 'image-1' }))
    const m = mountPage({ runners: [readyRunner()], globalKeys: ['thread.workspace.image.upload'], post, postRaw })
    await m.settle()
    const input = must(m.app.one('[data-testid="thread-image-input"]'), 'workspace image file input')
    const file = new File(['x'], 'one.png', { type: 'image/png' })
    ;(input.props.onChange as (event: unknown) => void)({ target: { files: [file], value: '' } })
    await m.settle()
    typeInto(m.app, 'title', 't')
    await submit(m.app)
    await m.settle()
    expect(postRaw.mock.calls[0][0]).toBe('/thread-images')
    expect(post.mock.calls.map(call => call[0])).toEqual(['/threads', '/threads/t9/messages'])
    expect(post.mock.calls[0][1]).not.toHaveProperty('imageIds')
    expect(post.mock.calls[1][1]).toMatchObject({ text: '', imageIds: ['image-1'] })
    m.app.unmount()
  })

  test('AC-8: an empty first message posts no message at all', async () => {
    const post = createThenMessage()
    const m = mountPage({ runners: [readyRunner()], post })
    await m.settle()

    typeInto(m.app, 'title', 't')
    // The field exists and is left empty (the form's own default).
    typeFirstMessage(m.app, '')
    await submit(m.app)
    await m.settle()

    expect(post.mock.calls.map(call => call[0])).toEqual(['/threads'])
    expect(m.nav).toHaveBeenCalledWith('/threads/t9')
    m.app.unmount()
  })

  test('AC-8 (edge): a first message of spaces alone is no message either', async () => {
    const post = createThenMessage()
    const m = mountPage({ runners: [readyRunner()], post })
    await m.settle()

    typeInto(m.app, 'title', 't')
    typeFirstMessage(m.app, '   ')
    await submit(m.app)
    await m.settle()

    expect(post.mock.calls.map(call => call[0])).toEqual(['/threads'])
    m.app.unmount()
  })

  test('AC-9: a create held for approval posts no message and opens the inbox at that request', async () => {
    const post = jest.fn(async () => ({ id: 'req1', permissionKey: 'thread.create', status: 'pending' }))
    const m = mountPage({ runners: [readyRunner()], post })
    await m.settle()

    typeInto(m.app, 'title', 't')
    typeFirstMessage(m.app, 'hello')
    await submit(m.app)
    await m.settle()

    // No thread exists yet, so nothing is messaged: the create is the only request.
    expect(post.mock.calls.map(call => call[0])).toEqual(['/threads'])
    expect(m.nav).toHaveBeenCalledWith('/approvals?id=req1')
    expect(m.nav).not.toHaveBeenCalledWith('/threads/t9')
    m.app.unmount()
  })

  test('AC-9 (edge): the workspace create key is recognised as the same pending answer', async () => {
    // POST /threads is gated on `thread.workspace.create`; the summary it answers with names that key.
    const post = jest.fn(async () => ({ id: 'req2', permissionKey: 'thread.workspace.create', status: 'pending' }))
    const m = mountPage({ runners: [readyRunner()], post })
    await m.settle()

    typeInto(m.app, 'title', 't')
    await submit(m.app)
    await m.settle()

    expect(post.mock.calls.map(call => call[0])).toEqual(['/threads'])
    expect(m.nav).toHaveBeenCalledWith('/approvals?id=req2')
    m.app.unmount()
  })

  test('AC-10: a failed first-message post retries the same message without creating a second thread', async () => {
    const post = jest.fn(async (path: string) => {
      if (path.endsWith('/messages') && post.mock.calls.length === 2) throw new ApiError(400, 'The thread is closing')
      return { id: 't9' }
    })
    const m = mountPage({ runners: [readyRunner()], post })
    await m.settle()

    typeInto(m.app, 'title', 't')
    typeFirstMessage(m.app, 'hello')
    await submit(m.app)
    await m.settle()

    expect(post.mock.calls.map(call => call[0])).toEqual(['/threads', '/threads/t9/messages'])
    expect(m.toast.errors).toHaveLength(1)
    expect(m.toast.errors[0]).toContain('fleet.threads.new.firstMessageFailed')
    expect(m.nav).not.toHaveBeenCalled()
    const retry = must(m.app.one('[data-testid="thread-retry-message"]'), 'retry button')
    await (retry.props.onClick as () => Promise<void>)()
    await m.settle()
    expect(post.mock.calls).toHaveLength(3)
    expect(post.mock.calls[2]).toEqual(post.mock.calls[1])
    expect(m.nav).toHaveBeenCalledWith('/threads/t9')
    expect(m.app.one('[role="alert"]')).toBeUndefined()
    m.app.unmount()
  })
})

test('a rejected personal creation recomputes the title from the next message', async () => {
  const post = jest.fn(async (_path: string, _body: unknown) => { throw new Error('refused') })
  const m = mountPage({ runners: [readyRunner()], post })
  await m.settle()
  for (const text of ['Initial draft', 'Edited draft']) {
    typeFirstMessage(m.app, text)
    await submit(m.app)
    await m.settle()
    expect(post).toHaveBeenLastCalledWith('/threads', expect.objectContaining({ title: text }))
  }
  m.app.unmount()
})

/**
 * thread-responsive-layout US-003: both new-thread forms start at a $10 cap. The mount injects no thread-start
 * draft, so `draft.initial` is undefined — the untouched form a person opens.
 */
describe('US-003 the workspace new-thread form starts at a $10 cap', () => {
  test('AC-9: WorkspaceThreadForm mounted with no draft shows the cost cap input with value 10', async () => {
    const m = mountPage({ runners: [runner({ id: 'rn1', threadBackends: native(['m1']) })] })
    try {
      await m.settle()
      const cap = must(inputIn(m.app, 'maxCostUsd'), 'cap input')
      expect(Number(cap.props.value)).toBe(10)
    } finally {
      m.app.unmount()
    }
  })
})
