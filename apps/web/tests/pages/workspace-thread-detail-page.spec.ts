import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, defineComponent, h, nextTick, ref, watch } from 'vue'
import type { Component } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { i18nStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { ToastRecorder } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError, extractApiError } from '../../composables/useApi'
import { useWorkspaceThread as createWorkspaceThread } from '~/composables/useWorkspaceThread'
import { useProjectRunnerSummaries as createProjectRunnerSummaries } from '~/composables/useProjectRunnerSummaries'
import { useProjectPermissionsFor as createProjectPermissionsFor } from '~/composables/usePermissions'
import { permissionSet } from '~/lib/permissions'
import type { EventSourceLike } from '~/lib/project-event-stream'
import type { FleetRunnerSummary } from '~/lib/fleet-types'
import type { ChatMessageDto, ThreadDetailDto } from '~/lib/thread-types'

/**
 * US-006 AC-1..AC-10, AC-12, AC-13: pages/threads/[id].vue — the WORKSPACE thread detail page.
 *
 * The page is mounted for real (mount-sfc) with the REAL `useWorkspaceThread` (US-004) over a
 * stubbed `$api`, so the requests under assertion are the ones the page actually triggers:
 * `GET /threads/t1`, `/threads/t1/messages`, `POST /threads/t1/messages`,
 * `POST /threads/t1/archive` and `GET /projects/<homeProject.slug>/fleet/runners`.
 *
 * Two component sets are used. By default every thread component is a named marker (one div per
 * component, carrying the props the page handed it), which is what AC-2..AC-5 assert on. For the
 * composer/controls interaction (AC-7..AC-9) the REAL ThreadHeader / ThreadTimeline / ThreadControls
 * / ThreadComposer are registered instead, so a real Enter press reaches the real controller.
 */

const pageFile = webFile('pages', 'threads', '[id]', 'index.vue')

/** The controller's live stream: one EventSource per mount, never opened (no `ready` frame). */
class StubEventSource implements EventSourceLike {
  static instances: StubEventSource[] = []
  readyState = 0
  onopen: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null

  constructor(readonly url: string) {
    StubEventSource.instances.push(this)
  }

  addEventListener(): void {}
  close(): void {}
}

const g = globalThis as Record<string, unknown>

const workspaceThread = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 't1',
  kind: 'WORKSPACE',
  repoId: null,
  baseRef: null,
  feature: null,
  homeProject: { slug: 'acme', name: 'Sandbox' },
  title: 'Plan the rollout',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: null,
  pendingQuestion: null,
  pendingApprovals: [],
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  ...over,
})

const message = (over: Record<string, unknown> = {}): ChatMessageDto => ({
  id: 'm1',
  seq: 1,
  jobId: null,
  turnId: null,
  role: 'assistant',
  authorUserId: null,
  clientMessageId: null,
  content: '',
  toolSummary: null,
  status: 'complete',
  errorReason: null,
  usage: null,
  costUsd: null,
  costSource: null,
  createdAt: '2026-10-14T00:00:00.000Z',
  ...over,
})

const runner = (over: Record<string, unknown> = {}): FleetRunnerSummary => ({
  id: 'rn1',
  name: 'wk-mac',
  os: 'linux',
  arch: 'x64',
  labels: [],
  enabled: true,
  online: true,
  profiles: [],
  threadBackends: { native: ['m1'], acp: [] },
  projectThreads: true,
  workspaceThreads: true,
  ...over,
})

/**
 * One marker component: a div carrying the component's name, with every declared prop rendered as a
 * `data-prop-<name>` attribute. `inheritAttrs: false` keeps the page's listeners off the data
 * attributes (they are read, never fired).
 */
function marker(name: string, props: string[] = []): Component {
  return defineComponent({
    name: `Marker_${name}`,
    inheritAttrs: false,
    props,
    setup(markerProps: Record<string, unknown>) {
      return () => h('div', {
        'data-testid': name,
        ...Object.fromEntries(props.map((prop) => {
          const value = markerProps[prop]
          return [`data-prop-${prop}`, typeof value === 'function' ? 'function' : JSON.stringify(value ?? null)]
        })),
      })
    },
  })
}

/** The five components the page must render, and the three it must not. */
const MARKERS: Record<string, Component> = {
  ThreadHeader: marker('page-thread-header'),
  FleetThreadsThreadHeader: marker('page-thread-header'),
  ThreadControls: marker('page-thread-controls', ['isCreator', 'maxCostUsd']),
  FleetThreadsThreadControls: marker('page-thread-controls', ['isCreator', 'maxCostUsd']),
  ThreadKodaToolsNotice: marker('page-thread-koda-tools-notice'),
  FleetThreadsThreadKodaToolsNotice: marker('page-thread-koda-tools-notice'),
  ThreadTimeline: marker('page-thread-timeline', ['slug', 'imageBasePath', 'discardAuthority']),
  FleetThreadsThreadTimeline: marker('page-thread-timeline', ['slug', 'imageBasePath', 'discardAuthority']),
  ThreadComposer: marker('page-thread-composer', ['composerState', 'showStop', 'send', 'uploadPath', 'canUploadImages', 'turnRunning', 'backendKind', 'hasWaitingMessage', 'mcpCatalog']),
  FleetThreadsThreadComposer: marker('page-thread-composer', ['composerState', 'showStop', 'send', 'uploadPath', 'canUploadImages', 'turnRunning', 'backendKind', 'hasWaitingMessage', 'mcpCatalog']),
  ThreadActionBar: marker('page-thread-action-bar'),
  FleetThreadsThreadActionBar: marker('page-thread-action-bar'),
  ThreadStaleBanner: marker('page-thread-stale-banner'),
  FleetThreadsThreadStaleBanner: marker('page-thread-stale-banner'),
  ThreadProjectCodeNotice: marker('page-thread-project-code-notice'),
  FleetThreadsThreadProjectCodeNotice: marker('page-thread-project-code-notice'),
}

/** The real thread components, registered under both their contract and Nuxt auto-import names. */
function realComponents(timelineMarker = false): Record<string, Component> {
  const globals = { useI18n: () => i18nStub() }
  const inert = defineComponent({ name: 'InertChild', setup: () => () => h('div', '') })
  const header = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadHeader.vue'), globals)
  const timeline = timelineMarker
    ? MARKERS.ThreadTimeline
    : loadSfc(webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue'), globals)
  const controls = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadControls.vue'), globals)
  const composer = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadComposer.vue'), globals)
  // thread-agents-modes US-012: mount the real approval panel and runner cards.
  const approvalCard = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadApprovalCard.vue'), globals, {
    '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: jest.fn(), approvalRequestsVersion: ref(0) }) },
  })
  const reviewPanel = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadReview.vue'), globals)
  const queuedNotice = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadQueuedNotice.vue'), globals)
  return {
    ...MARKERS,
    ThreadApprovalCard: approvalCard,
    FleetThreadsThreadReview: reviewPanel,
    FleetThreadsThreadApprovalCard: approvalCard,
    FleetThreadsThreadQueuedNotice: queuedNotice,
    ThreadHeader: header,
    FleetThreadsThreadHeader: header,
    ThreadTimeline: timeline,
    FleetThreadsThreadTimeline: timeline,
    ThreadControls: controls,
    FleetThreadsThreadControls: controls,
    ThreadComposer: composer,
    FleetThreadsThreadComposer: composer,
    // The timeline's children: this spec asserts the page's wiring, not the transcript's own
    // rendering (tests/components/thread-timeline.spec.ts covers that).
    ThreadMessage: inert,
    FleetThreadsThreadMessage: inert,
    ThreadToolChip: inert,
    FleetThreadsThreadToolChip: inert,
    ThreadQuestionCard: inert,
    FleetThreadsThreadQuestionCard: inert,
    ThreadJobCard: inert,
    FleetThreadsThreadJobCard: inert,
    ThreadWriteMarker: inert,
    FleetThreadsThreadWriteMarker: inert,
    FleetJobStateBadge: inert,
  }
}

interface PostCall {
  path: string
  body: unknown
}

/**
 * thread-steer US-007: a timeline that fires the discard a waiting message's control would. The page must relay it to
 * the controller, which owns the scope-aware route.
 */
function discardTimelineMarker(): Component {
  return defineComponent({
    name: 'DiscardTimelineMarker',
    emits: ['discard'],
    setup(_props: unknown, { emit }: { emit: (event: string, id: string) => void }) {
      return () => h('button', { 'data-testid': 'page-timeline-discard', onClick: () => emit('discard', 'm2') }, 'discard m2')
    },
  })
}

interface CapturedHead {
  title?: unknown
}

interface PageMount {
  app: Mounted
  get: jest.Mock
  post: jest.Mock
  patch: jest.Mock
  paths: string[]
  posts: PostCall[]
  toasts: ToastRecorder
  useWorkspaceThread: jest.Mock
  stopHolder: jest.Mock
  head: () => CapturedHead
  /** Resolves the pending `GET /threads/t1` (only meaningful with `threadGet: 'pending'`). */
  resolveThread: () => void
  settle: () => Promise<void>
}

/**
 * Mounts the page with the real `useWorkspaceThread` (spied, so AC-1 can see the id the page passed
 * it) and the real `useProjectRunnerSummaries`, both over the stubbed `$api`.
 */
function mountPage(over: {
  thread?: ThreadDetailDto
  messages?: ChatMessageDto[]
  runners?: FleetRunnerSummary[]
  /** 'resolve' (default) | 'pending' | 'notFound' | 'notFoundOnce' (the retry then succeeds). */
  threadGet?: 'resolve' | 'pending' | 'notFound' | 'notFoundOnce'
  /** R3-58: 'pending' keeps the first transcript read open. */
  messagesGet?: 'resolve' | 'pending'
  /** The error `POST /threads/t1/messages` rejects with. */
  sendError?: unknown
  /** The body `POST /threads/t1/messages` answers instead of the created message (US-001: a pending approval). */
  sendAnswer?: () => unknown
  /** true registers the real thread components (the composer/controls interaction specs). */
  real?: boolean
  timelineMarker?: boolean
  /**
   * thread-steer US-007: registers a timeline that only fires `discard` for m2, so the page's relay to the controller
   * is what a test sees (the real ThreadTimeline is covered by tests/components/thread-timeline.spec.ts).
   */
  timelineDiscardMarker?: boolean
  /** The keys `GET /me/permissions?project=acme` answers with (US-012 F2: the home project's permission set). */
  permissionKeys?: string[]
  /** 'resolve' (default) | 'pending' | 'reject': how the home project's permissions answer. */
  permissionGet?: 'resolve' | 'pending' | 'reject'
  /**
   * thread-images US-014: the GLOBAL keys `GET /me/permissions` (no project) answers with. The workspace image upload
   * is a global permission, so the composer's attach gate reads this second, scope-less read.
   */
  globalPermissionKeys?: string[]
  /**
   * branch fix B4: what the discard route answers instead of the default empty object — `ApprovalPendingFilter`
   * answers the approval request for a held write.
   */
  discardAnswer?: () => unknown
} = {}): PageMount {
  const thread = over.thread ?? workspaceThread()
  const paths: string[] = []
  const posts: PostCall[] = []
  let threadAttempts = 0
  let resolvePending: ((value: ThreadDetailDto) => void) | null = null
  const pending = new Promise<ThreadDetailDto>((resolve) => { resolvePending = resolve })

  const get = jest.fn(async (path: string, options?: { query?: Record<string, unknown> }) => {
    paths.push(path)
    if (path === '/threads/t1') {
      threadAttempts += 1
      if (over.threadGet === 'pending') return pending
      if (over.threadGet === 'notFound' || (over.threadGet === 'notFoundOnce' && threadAttempts === 1)) {
        throw new ApiError(404, 'Thread not found')
      }
      return thread
    }
    if (path === '/threads/t1/messages') {
      if (over.messagesGet === 'pending') return new Promise(() => undefined)
      return { items: over.messages ?? [] }
    }
    if (path === '/projects/acme/fleet/runners') return { records: over.runners ?? [], hasNext: false }
    if (path === '/me/permissions' && options?.query === undefined) {
      // The scope-less read: the caller's GLOBAL keys (thread-images US-014 gates the workspace upload on them).
      return { keys: over.globalPermissionKeys ?? [] }
    }
    if (path === '/me/permissions') {
      if (over.permissionGet === 'pending') return new Promise(() => undefined)
      if (over.permissionGet === 'reject') throw new ApiError(500, 'permissions exploded')
      return { keys: over.permissionKeys ?? ['thread.answer'] }
    }
    return {}
  })
  const post = jest.fn(async (path: string, body?: unknown) => {
    posts.push({ path, body })
    if (path === '/threads/t1/messages' && over.sendError !== undefined) throw over.sendError
    if (path === '/threads/t1/messages' && over.sendAnswer !== undefined) return over.sendAnswer()
    if (path === '/threads/t1/messages') return { message: message({ content: String((body as { text?: unknown } | undefined)?.text ?? '') }) }
    if (path === '/threads/t1/messages/m2/discard' && over.discardAnswer !== undefined) return over.discardAnswer()
    return {}
  })
  const patch = jest.fn(async () => ({}))
  const toasts = toastRecorder()
  let head: CapturedHead = {}

  g.EventSource = StubEventSource
  g.useApi = () => ({ $api: { get, post, patch } })
  g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok'), user: ref({ id: 'u1', email: 'owner@k.t' }) })

  const stopHolder = jest.fn(async () => ({ ok: true as const }))
  const useWorkspaceThread = jest.fn((id: string) => {
    const controller = createWorkspaceThread(id)
    controller.stopHolder = stopHolder
    return controller
  })
  const useProjectRunnerSummaries = jest.fn(() => createProjectRunnerSummaries())
  // thread-agents-modes US-012: the page reads the home project's permission keys through this one, so it runs for real
  // against the stubbed `$api` (its own `useApi()` resolves to the global set below).
  const useProjectPermissionsFor = jest.fn((slug: () => string | null) => createProjectPermissionsFor(slug))
  // thread-images US-014: the workspace image upload is a GLOBAL key, so the page reads the scope-less permission set.
  const useGlobalPermissions = jest.fn(() => ({
    permissions: Vue.computed(() => permissionSet(over.globalPermissionKeys ?? [])),
    pending: ref(false),
    error: ref<unknown>(null),
    refresh: async (): Promise<void> => undefined,
  }))

  const timeline = over.timelineDiscardMarker === true ? discardTimelineMarker() : null
  const app = mountSfc(pageFile, {
    components: over.real === true
      ? { ...uiStubs, ...realComponents(over.timelineMarker === true) }
      : { ...uiStubs, ...MARKERS, ...(timeline === null ? {} : { ThreadTimeline: timeline, FleetThreadsThreadTimeline: timeline }) },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref, computed, watch, nextTick,
      definePageMeta: () => undefined,
      useI18n: () => i18nStub(),
      useApi: g.useApi,
      useAuth: g.useAuth,
      useRoute: () => ({ params: { id: 't1' } }),
      useAppToast: () => toasts,
      useHead: (value: unknown) => {
        Vue.watchEffect(() => {
          head = (typeof value === 'function' ? value() : value) as CapturedHead
        })
      },
      useWorkspaceThread,
      useProjectRunnerSummaries,
      useProjectPermissionsFor,
      useGlobalPermissions,
    },
  })

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }

  return {
    app,
    get,
    post,
    patch,
    paths,
    posts,
    toasts,
    useWorkspaceThread,
    stopHolder,
    head: () => head,
    resolveThread: () => resolvePending?.(thread),
    settle,
  }
}

/** The resolved title useHead received: `title` may be a value or a function. */
function headTitle(head: CapturedHead): unknown {
  return typeof head.title === 'function' ? (head.title as () => unknown)() : head.title
}

/** The first node with the given `data-testid`. */
const byTestId = (app: Mounted, id: string): FakeNode | undefined => app.one(`[data-testid="${id}"]`)

/** The first uiStubs element (they carry `data-stub`, not `data-testid`). */
const byStub = (app: Mounted, id: string): FakeNode | undefined => app.one(`[data-stub="${id}"]`)

/** The `data-prop-<name>` a marker rendered, JSON-decoded. */
function markerProp(app: Mounted, id: string, prop: string): unknown {
  const node = byTestId(app, id)
  return node === undefined ? undefined : JSON.parse(String(node.props[`data-prop-${prop}`]))
}

/** Fires an element's click handler. */
function click(node: FakeNode): void {
  (node.props.onClick as () => void)()
}

/** Fires a named listener prop (`@retry` reaches a stub as `onRetry`). */
function fire(node: FakeNode, handler: string): void {
  (node.props[handler] as () => void)()
}

/** The composer's textarea stub (or a native textarea). */
const textarea = (app: Mounted): FakeNode | undefined => app.one('[data-stub="textarea"]') ?? app.one('textarea')

/** Types `value` into the composer and presses Enter, exactly as a browser would. */
function typeAndEnter(app: Mounted, value: string): boolean {
  const field = textarea(app)
  if (field === undefined) return false
  const onUpdate = field.props['onUpdate:modelValue']
  const onInput = field.props.onInput
  if (typeof onUpdate === 'function') (onUpdate as (value: string) => void)(value)
  else if (typeof onInput === 'function') (onInput as (event: { target: { value: string } }) => void)({ target: { value: value } })
  else return false
  const onKeydown = field.props.onKeydown
  if (typeof onKeydown !== 'function') return false
  ;(onKeydown as (event: { key: string; shiftKey?: boolean; preventDefault: () => void }) => void)({
    key: 'Enter',
    shiftKey: false,
    preventDefault: () => undefined,
  })
  return true
}

afterEach(() => {
  StubEventSource.instances = []
  delete g.EventSource
  delete g.useApi
  delete g.useAuth
})

/**
 * The first mount of the real page compiles it and every module it imports, which is slow on a loaded machine (this
 * suite runs beside the other packages' suites). The warm-up pays that cost in a hook with its own budget, so no
 * test's own five seconds carries it.
 */
beforeAll(async () => {
  const warm = mountPage({ real: true })
  await warm.settle()
  warm.app.unmount()
  StubEventSource.instances = []
  delete g.EventSource
  delete g.useApi
  delete g.useAuth
}, 60_000)

describe('US-008 workspace Start now permission and interaction', () => {
  const queued = () => workspaceThread({
    queuedTurn: { jobId: 'queued-job', queuedAt: '', verdict: 'no_fit', reasons: [{ runnerName: 'wk', reason: 'busy', runnerId: 'r1', holders: [{ id: 'holder-thread', title: 'Holder', jobId: 'holder-job', turnId: 'holder-turn', createdById: 'u1' }] }] },
  })

  test('AC-4: a home-project own-row stop grant exposes Start now for a holder with a turn', async () => {
    const m = mountPage({ real: true, thread: queued(), permissionKeys: ['thread.stop.own'] })
    await m.settle()
    expect(m.app.find('button').some(button => m.app.textOf(button).includes('fleet.threads.queued.startNow'))).toBe(true)
    m.app.unmount()
  })

  test('AC-5: no home-project own-row stop grant hides Start now', async () => {
    const m = mountPage({ real: true, thread: queued(), permissionKeys: [] })
    await m.settle()
    expect(m.app.text()).not.toContain('fleet.threads.queued.startNow')
    m.app.unmount()
  })

  test('AC-6: Start now confirms then stops the holder by id, job and turn', async () => {
    const m = mountPage({ real: true, thread: queued(), permissionKeys: ['thread.stop.own'] })
    await m.settle()
    const button = m.app.find('button').find(node => m.app.textOf(node).includes('fleet.threads.queued.startNow'))
    expect(button).toBeDefined()
    if (button !== undefined) click(button)
    await m.settle()
    expect(m.stopHolder).toHaveBeenCalledWith('holder-thread', 'holder-job', 'holder-turn')
    m.app.unmount()
  })
})

describe('US-004 queued-turn notice and refresh', () => {
  test('AC-7: workspace thread page renders queued-turn notice', async () => {
    const m = mountPage({ real: true, thread: workspaceThread({ queuedTurn: { jobId: 'j', queuedAt: '', verdict: 'no_fit', reasons: [] } }) })
    await m.settle()
    expect(byTestId(m.app, 'thread-queued-notice')).toBeDefined()
    m.app.unmount()
  })

  test('AC-10: queued workspace thread reloads detail after 30 seconds', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const m = mountPage({ thread: workspaceThread({ activeJob: { id: 'j1', state: 'QUEUED' } }) })
    await m.settle()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(m.get.mock.calls.filter(call => call[0] === '/threads/t1')).toHaveLength(2)
    m.app.unmount()
    jest.useRealTimers()
  })
})

describe('US-002: workspace thread cap wiring', () => {
  test('AC-7: passes workspace maxCostUsd to ThreadControls', async () => {
    const m = mountPage({ thread: workspaceThread({ maxCostUsd: '0.5' }) })
    await m.settle()
    expect(markerProp(m.app, 'page-thread-controls', 'maxCostUsd')).toBe('0.5')
    m.app.unmount()
  })
})

describe('US-020 workspace MCP catalog wiring', () => {
  test('AC-3: native workspace thread passes session catalog to composer', async () => {
    const catalog = { docs: { at: 'now', resources: [], prompts: [] } }
    const m = mountPage({ thread: workspaceThread({ session: { jobId:'j1', state:'live', resumed:false, contextReset:false, reason:null, at:'', mcpCatalog:catalog } }) })
    await m.settle()
    expect(markerProp(m.app, 'page-thread-composer', 'mcpCatalog')).toEqual(catalog)
    m.app.unmount()
  })
})

describe('US-006 AC-1..AC-6: pages/threads/[id].vue — the loaded thread', () => {
  test('AC-1: mounting for route id t1 loads the thread through useWorkspaceThread(t1) and requests GET /threads/t1', async () => {
    const m = mountPage()
    await m.settle()

    expect(m.useWorkspaceThread).toHaveBeenCalledWith('t1')
    expect(m.get).toHaveBeenCalledWith('/threads/t1')
    expect(m.paths[0]).toBe('/threads/t1')
    m.app.unmount()
  })

  test('AC-2: a loaded thread renders ThreadHeader, ThreadControls, ThreadKodaToolsNotice, ThreadTimeline and ThreadComposer', async () => {
    const m = mountPage()
    await m.settle()

    for (const id of ['page-thread-header', 'page-thread-controls', 'page-thread-koda-tools-notice', 'page-thread-timeline', 'page-thread-composer']) {
      expect(byTestId(m.app, id)).toBeDefined()
    }
    m.app.unmount()
  })

  test('AC-2 (real components): the real header, controls, timeline and composer render for a loaded thread', async () => {
    const m = mountPage({ real: true })
    await m.settle()

    expect(byTestId(m.app, 'thread-header')).toBeDefined()
    expect(byTestId(m.app, 'thread-controls')).toBeDefined()
    expect(byTestId(m.app, 'thread-timeline')).toBeDefined()
    expect(byTestId(m.app, 'thread-composer')).toBeDefined()
    expect(m.app.text()).toContain('Plan the rollout')
    m.app.unmount()
  })

  test('AC-3: the page renders no ThreadActionBar, no ThreadStaleBanner and no ThreadProjectCodeNotice', async () => {
    const m = mountPage()
    await m.settle()

    expect(byTestId(m.app, 'page-thread-timeline')).toBeDefined()
    expect(byTestId(m.app, 'page-thread-action-bar')).toBeUndefined()
    expect(byTestId(m.app, 'page-thread-stale-banner')).toBeUndefined()
    expect(byTestId(m.app, 'page-thread-project-code-notice')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-4: ThreadControls receives is-creator true for a loaded thread', async () => {
    const m = mountPage()
    await m.settle()

    expect(markerProp(m.app, 'page-thread-controls', 'isCreator')).toBe(true)
    m.app.unmount()
  })

  test('AC-4 (real controls): the loaded thread shows the creator-only Raise cap control', async () => {
    const m = mountPage({ real: true })
    await m.settle()

    expect(byTestId(m.app, 'thread-raise-cap')).toBeDefined()
    m.app.unmount()
  })

  test('AC-4 (wiring): isCreator reaches composerState, so the loaded thread has a sendable composer', async () => {
    const m = mountPage()
    await m.settle()

    expect(markerProp(m.app, 'page-thread-composer', 'composerState')).toEqual({ canSend: true, reason: null })
    expect(markerProp(m.app, 'page-thread-composer', 'showStop')).toBe(false)
    m.app.unmount()
  })

  test('US-015 AC-6: workspace page passes the workspace image endpoint to ThreadTimeline', async () => {
    const m = mountPage({ thread: workspaceThread({ id: 'workspace-1' }) })
    await m.settle()
    expect(markerProp(m.app, 'page-thread-timeline', 'imageBasePath')).toBe('/threads/t1/images')
    m.app.unmount()
  })

  test('AC-5: ThreadTimeline receives the thread home project slug as its slug prop', async () => {
    const m = mountPage({ thread: workspaceThread({ homeProject: { slug: 'sandbox-2', name: 'Sandbox' } }) })
    await m.settle()

    expect(markerProp(m.app, 'page-thread-timeline', 'slug')).toBe('sandbox-2')
    m.app.unmount()
  })

  test('AC-6: after the thread has loaded the page reads GET /projects/acme/fleet/runners and never the project repo list', async () => {
    const m = mountPage({ real: true, runners: [runner()] })
    await m.settle()

    expect(m.get).toHaveBeenCalledWith('/projects/acme/fleet/runners', { query: { size: '100' } })
    expect(m.paths.filter(path => path.endsWith('/fleet/repos'))).toEqual([])
    // "after the thread has loaded": the thread read comes first, the summaries read follows it.
    expect(m.paths.indexOf('/projects/acme/fleet/runners')).toBeGreaterThan(m.paths.indexOf('/threads/t1'))
    // …and the summaries reach the header (the loaded runner line).
    expect(m.app.text()).toContain('wk-mac')
    m.app.unmount()
  })
})

describe('US-006 AC-7..AC-9: pages/threads/[id].vue — send and archive', () => {
  test('US-005 AC-8: workspace composer remains owner-enabled while project permissions are still pending', async () => {
    const m = mountPage({ real: true, permissionGet: 'pending' })
    await m.settle()

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()
    expect(m.posts.map(call => call.path)).toEqual(['/threads/t1/messages'])
    expect(byTestId(m.app, 'thread-composer-input')?.props['model-value']).toBe('')
    m.app.unmount()
  })

  test('AC-7: sending from the composer posts to /threads/t1/messages', async () => {
    const m = mountPage({ real: true })
    await m.settle()

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()

    expect(m.posts).toEqual([{ path: '/threads/t1/messages', body: { text: 'hello', clientMessageId: expect.any(String) } }])
    expect(byTestId(m.app, 'thread-composer-input')?.props['model-value']).toBe('')
    m.app.unmount()
  })

  test('AC-8: confirming Archive in the controls posts to /threads/t1/archive', async () => {
    const m = mountPage({ real: true })
    await m.settle()

    const archive = byTestId(m.app, 'thread-archive')
    expect(archive).toBeDefined()
    if (archive !== undefined) click(archive)
    await m.settle()

    const confirm = byTestId(m.app, 'thread-archive-confirm')
    expect(confirm).toBeDefined()
    if (confirm !== undefined) click(confirm)
    await m.settle()

    expect(m.posts.map(call => call.path)).toEqual(['/threads/t1/archive'])
    m.app.unmount()
  })

  test('AC-9: a failed send toasts extractApiError of the error', async () => {
    const error = new ApiError(500, 'composer exploded')
    const m = mountPage({ real: true, sendError: error })
    await m.settle()

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()

    expect(m.toasts.errors).toEqual([extractApiError(error)])
    m.app.unmount()
  })

  test('US-001: a send that waits for approval names the request and toasts no error', async () => {
    const m = mountPage({
      real: true,
      sendAnswer: () => ({
        id: 'approval-thread.message.send',
        permissionKey: 'thread.workspace.message.send',
        projectId: null,
        actorType: 'USER',
        actorId: 'u1',
        onBehalfOfType: null,
        onBehalfOfId: null,
        origin: 'rest',
        redeem: false,
        requiredMode: 'human',
        status: 'pending',
        satisfiedBy: null,
        approverType: null,
        approverId: null,
        expiresAt: '2026-11-25T00:10:00.000Z',
        decidedAt: null,
        settledAt: null,
        createdAt: '2026-11-25T00:00:00.000Z',
      }),
    })
    await m.settle()

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()

    expect(m.toasts.errors).toEqual([])
    expect(m.app.one('[data-testid="thread-composer-pending"]')).toBeDefined()
    // Nothing was written: the draft is still there to send again.
    expect(byTestId(m.app, 'thread-composer-input')?.props['model-value']).toBe('hello')
    m.app.unmount()
  })

  test('branch fix B4: the composer pending notice links to the global approvals inbox', async () => {
    const m = mountPage({
      real: true,
      sendAnswer: () => ({
        id: 'approval-workspace-send',
        permissionKey: 'thread.workspace.message.send',
        projectId: null,
        actorType: 'USER',
        actorId: 'u1',
        onBehalfOfType: null,
        onBehalfOfId: null,
        origin: 'rest',
        redeem: false,
        requiredMode: 'human',
        status: 'pending',
        satisfiedBy: null,
        approverType: null,
        approverId: null,
        expiresAt: '2026-11-25T00:10:00.000Z',
        decidedAt: null,
        settledAt: null,
        createdAt: '2026-11-25T00:00:00.000Z',
      }),
    })
    await m.settle()

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()

    const note = byTestId(m.app, 'thread-composer-pending')
    expect(note).toBeDefined()
    const link = note ? m.app.one('[data-testid="thread-composer-pending-link"]', note) : undefined
    expect(link?.props.to).toBe('/approvals?id=approval-workspace-send')
    expect(link ? m.app.textOf(link) : '').toBe('approvals.inbox.title')
    m.app.unmount()
  })

  test('web-ux-p1-fixes US-003 AC-6: a pending send followed by Enter with the unchanged draft sends once', async () => {
    const m = mountPage({
      real: true,
      sendAnswer: () => ({
        id: 'approval-workspace-send',
        permissionKey: 'thread.workspace.message.send',
        projectId: null,
        actorType: 'USER',
        actorId: 'u1',
        onBehalfOfType: null,
        onBehalfOfId: null,
        origin: 'rest',
        redeem: false,
        requiredMode: 'human',
        status: 'pending',
        satisfiedBy: null,
        approverType: null,
        approverId: null,
        expiresAt: '2026-11-25T00:10:00.000Z',
        decidedAt: null,
        settledAt: null,
        createdAt: '2026-11-25T00:00:00.000Z',
      }),
    })
    await m.settle()

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()
    expect(m.posts).toHaveLength(1)

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()
    expect(m.posts).toHaveLength(1)
    expect(byTestId(m.app, 'thread-send')?.props.disabled).toBe(true)
    m.app.unmount()
  })
})

describe('US-006 wiring: pages/threads/[id].vue — the other session controls', () => {
  test('Wiring: End session posts to /threads/t1/end-session while the session is live', async () => {
    const m = mountPage({
      real: true,
      thread: workspaceThread({ activeJob: { id: 'j1', state: 'RUNNING' } }),
    })
    await m.settle()

    const end = byTestId(m.app, 'thread-end-session')
    expect(end).toBeDefined()
    if (end !== undefined) click(end)
    await m.settle()

    expect(m.posts.map(call => call.path)).toEqual(['/threads/t1/end-session'])
    m.app.unmount()
  })

  test('Wiring: confirming the Raise cap dialog patches /threads/t1 with the new cap', async () => {
    const m = mountPage({ real: true })
    await m.settle()

    const raise = byTestId(m.app, 'thread-raise-cap')
    expect(raise).toBeDefined()
    if (raise !== undefined) click(raise)
    await m.settle()

    const field = byTestId(m.app, 'thread-cap-input')
    expect(field).toBeDefined()
    const onInput = field?.props.onInput
    expect(typeof onInput).toBe('function')
    if (typeof onInput === 'function') (onInput as (event: { target: { value: string } }) => void)({ target: { value: '8' } })
    await m.settle()

    const confirm = byTestId(m.app, 'thread-cap-confirm')
    expect(confirm).toBeDefined()
    if (confirm !== undefined) click(confirm)
    await m.settle()

    expect(m.patch).toHaveBeenCalledWith('/threads/t1', { maxCostUsd: 8 })
    m.app.unmount()
  })

  test('Wiring: stopping a running turn posts to /threads/t1/stop', async () => {
    const m = mountPage({ real: true, permissionKeys: ['thread.stop.own'], messages: [message({ status: 'streaming' })] })
    await m.settle()

    const stop = byTestId(m.app, 'thread-stop')
    expect(stop).toBeDefined()
    if (stop !== undefined) click(stop)
    await m.settle()

    expect(m.posts.map(call => call.path)).toEqual(['/threads/t1/stop'])
    m.app.unmount()
  })
})

describe('US-006 AC-10, AC-12, AC-13: pages/threads/[id].vue — load failure, title and ordering', () => {
  test('AC-10: when GET /threads/t1 answers 404 the page shows the error state', async () => {
    const m = mountPage({ threadGet: 'notFound' })
    await m.settle()

    expect(byStub(m.app, 'error-state')).toBeDefined()
    expect(byStub(m.app, 'loading-state')).toBeUndefined()
    expect(byTestId(m.app, 'page-thread-header')).toBeUndefined()
    m.app.unmount()
  })

  test('R3-58: while the first transcript read is pending the page shows a loading state, not an empty timeline', async () => {
    const m = mountPage({ messagesGet: 'pending' })
    await m.settle()

    expect(byTestId(m.app, 'page-thread-header')).toBeDefined()
    expect(byStub(m.app, 'loading-state')).toBeDefined()
    expect(byTestId(m.app, 'page-thread-timeline')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-10 (retry): the error state retries the load and renders the thread when it succeeds', async () => {
    const m = mountPage({ threadGet: 'notFoundOnce' })
    await m.settle()

    const error = byStub(m.app, 'error-state')
    expect(error).toBeDefined()
    if (error !== undefined) fire(error, 'onRetry')
    await m.settle()

    expect(m.get.mock.calls.filter(call => call[0] === '/threads/t1')).toHaveLength(2)
    expect(byTestId(m.app, 'page-thread-header')).toBeDefined()
    expect(byStub(m.app, 'error-state')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-12: the tab title gains the bullet prefix while a turn runs', async () => {
    const m = mountPage({ messages: [message({ status: 'streaming' })] })
    await m.settle()

    expect(headTitle(m.head())).toBe('• Plan the rollout')
    m.app.unmount()
  })

  test('AC-12 (control): the tab title is the bare thread title when no turn is running', async () => {
    const m = mountPage({ messages: [message({ status: 'complete' })] })
    await m.settle()

    expect(headTitle(m.head())).toBe('Plan the rollout')
    m.app.unmount()
  })

  test('AC-13: no /fleet/runners request is made while the thread request is still pending', async () => {
    const m = mountPage({ threadGet: 'pending' })
    await m.settle()

    expect(m.paths).toEqual(['/threads/t1'])
    expect(m.paths.filter(path => path.endsWith('/fleet/runners'))).toEqual([])
    // A pending thread is not a failed one: the page waits instead of claiming an error.
    expect(byStub(m.app, 'loading-state')).toBeDefined()
    expect(byStub(m.app, 'error-state')).toBeUndefined()

    m.resolveThread()
    await m.settle()

    expect(m.paths).toContain('/projects/acme/fleet/runners')
    expect(byTestId(m.app, 'page-thread-header')).toBeDefined()
    m.app.unmount()
  })
})

/**
 * thread-agents-modes US-012 AC-11: the WORKSPACE thread page's session approvals.
 *
 * A WORKSPACE thread is not project-scoped, so its approval decisions go to the personal
 * `/threads/:id/approvals/:requestId` route — the same card component the project page renders, over
 * the shared controller (whose `threadPath` is what differs). There is no mode control here: a
 * WORKSPACE thread has no worktree to publish and is always `read`, and the API has no workspace
 * mode route.
 */
const pendingApproval = (over: Record<string, unknown> = {}) => ({
  requestId: 'req1',
  tool: 'bash',
  summary: 'Run the migration',
  command: 'bun run db:migrate',
  reason: 'The schema changed',
  expiresAt: '2099-10-14T10:10:00.000Z',
  ...over,
})

describe('US-012 AC-11: pages/threads/[id].vue — session approvals', () => {
  test('AC-11: the thread pendingApprovals render as cards and Approve posts to the workspace approval endpoint', async () => {
    const m = mountPage({
      real: true,
      thread: workspaceThread({ pendingApprovals: [pendingApproval({ requestId: 'req-7' })] }),
    })
    await m.settle()

    const approve = byTestId(m.app, 'thread-approval-approve')
    expect(approve).toBeDefined()
    expect(m.app.text()).toContain('bun run db:migrate')
    if (approve !== undefined) click(approve)
    await m.settle()

    expect(m.posts).toEqual([{ path: '/threads/t1/approvals/req-7', body: { decision: 'allow' } }])
    m.app.unmount()
  })

  test('B7: Trust then Confirm on an incomplete review posts the exact grant to the workspace approval route', async () => {
    const webReview = { readCount: 3, incomplete: true, reads: [{ seq: 3, title: 'T', url: 'https://example.com/3' }] }
    const m = mountPage({
      real: true,
      thread: workspaceThread({ pendingApprovals: [pendingApproval({ requestId: 'req-t', tool: 'web_fetch', webExposure: true, webReview })] }),
    })
    await m.settle()

    const trust = byTestId(m.app, 'thread-approval-trust')
    expect(trust).toBeDefined()
    if (trust !== undefined) click(trust)
    await m.settle()
    expect(m.posts).toEqual([])
    const confirm = byTestId(m.app, 'thread-approval-trust-confirm')
    expect(confirm).toBeDefined()
    if (confirm !== undefined) click(confirm)
    await m.settle()

    expect(m.posts).toEqual([{ path: '/threads/t1/approvals/req-t', body: { decision: 'allow', webTrust: { grant: 'until-next-read', throughReadCount: 3, confirmOmitted: true } } }])
    m.app.unmount()
  })

  test('AC-11 (deny): Deny posts decision deny to the same workspace route', async () => {
    const m = mountPage({
      real: true,
      thread: workspaceThread({ pendingApprovals: [pendingApproval({ requestId: 'req-8' })] }),
    })
    await m.settle()

    const deny = byTestId(m.app, 'thread-approval-deny')
    expect(deny).toBeDefined()
    if (deny !== undefined) click(deny)
    await m.settle()

    expect(m.posts).toEqual([{ path: '/threads/t1/approvals/req-8', body: { decision: 'deny' } }])
    m.app.unmount()
  })

  test('AC-11 (empty): a thread with no pending approval renders no card', async () => {
    const m = mountPage({ real: true, thread: workspaceThread({ pendingApprovals: [] }) })
    await m.settle()

    expect(byTestId(m.app, 'thread-approval')).toBeUndefined()
    m.app.unmount()
  })

  test('the workspace page renders no mode control (no workspace mode route)', async () => {
    const m = mountPage({ real: true })
    await m.settle()

    expect(byTestId(m.app, 'thread-mode')).toBeUndefined()
    m.app.unmount()
  })
})
/**
 * thread-agents-modes US-012 (fix round 1, F2): the approval controls follow `thread.answer` in the thread's home
 * project, not just "a loaded thread".
 *
 * The decision route is gated on `thread.answer` checked with the thread's project (`thread.projectId`, its home
 * project) and the creator as the resource, so the own-row grant counts and an any-row grant counts; no key at all
 * must leave the card read-only. The scope is only known once the thread has loaded, so the page reads the home
 * project's keys after that and every gate stays closed while the read is in flight or after it failed.
 */
describe('US-012 F2: pages/threads/[id].vue — the approval gate', () => {
  const withApproval = () => workspaceThread({ pendingApprovals: [pendingApproval()] })

  test('a creator holding no thread.answer sees the request but no decision controls', async () => {
    const m = mountPage({ real: true, thread: withApproval(), permissionKeys: [] })
    await m.settle()

    expect(byTestId(m.app, 'thread-approval')).toBeDefined()
    expect(byTestId(m.app, 'thread-approval-approve')).toBeUndefined()
    expect(byTestId(m.app, 'thread-approval-deny')).toBeUndefined()
    expect(byTestId(m.app, 'thread-approval-awaiting')).toBeDefined()
    m.app.unmount()
  })

  test('an own-row thread.answer grant enables both controls', async () => {
    const m = mountPage({ real: true, thread: withApproval(), permissionKeys: ['thread.answer.own'] })
    await m.settle()

    expect(byTestId(m.app, 'thread-approval-approve')).toBeDefined()
    expect(byTestId(m.app, 'thread-approval-deny')).toBeDefined()
    m.app.unmount()
  })

  test('an any-row thread.answer grant enables both controls', async () => {
    const m = mountPage({ real: true, thread: withApproval(), permissionKeys: ['thread.answer'] })
    await m.settle()

    expect(byTestId(m.app, 'thread-approval-approve')).toBeDefined()
    expect(byTestId(m.app, 'thread-approval-deny')).toBeDefined()
    m.app.unmount()
  })

  test("the keys are read from the thread's home project, after the thread has loaded", async () => {
    const m = mountPage({ real: true, thread: withApproval(), permissionKeys: ['thread.answer'] })
    await m.settle()

    expect(m.get).toHaveBeenCalledWith('/me/permissions', { query: { project: 'acme' } })
    expect(m.paths.indexOf('/threads/t1')).toBeLessThan(m.paths.indexOf('/me/permissions'))
    m.app.unmount()
  })

  test('while the home project permissions are still loading the controls stay closed', async () => {
    const m = mountPage({ real: true, thread: withApproval(), permissionGet: 'pending' })
    await m.settle()

    expect(byTestId(m.app, 'thread-approval')).toBeDefined()
    expect(byTestId(m.app, 'thread-approval-approve')).toBeUndefined()
    m.app.unmount()
  })

  test('a failed permissions read keeps the controls closed', async () => {
    const m = mountPage({ real: true, thread: withApproval(), permissionGet: 'reject' })
    await m.settle()

    expect(byTestId(m.app, 'thread-approval-approve')).toBeUndefined()
    m.app.unmount()
  })
})

/**
 * thread-images US-014 AC-10: the workspace page's composer upload wiring.
 *
 * A WORKSPACE thread is not project-scoped, so its images upload to the top-level `/thread-images` route, which
 * declares the GLOBAL `thread.workspace.image.upload` key. The marker composer renders both values, and the gate is
 * asserted as a prop (the AC-12 question on this page) rather than inferred from a missing button.
 */
describe('US-014 AC-10: pages/threads/[id].vue — composer image wiring', () => {
  test('AC-10: the composer receives the workspace image upload path /thread-images', async () => {
    const m = mountPage({ globalPermissionKeys: ['thread.workspace.image.upload'] })
    await m.settle()

    expect(markerProp(m.app, 'page-thread-composer', 'uploadPath')).toBe('/thread-images')
    m.app.unmount()
  })

  test('the attach gate follows the global thread.workspace.image.upload key', async () => {
    const allowed = mountPage({ globalPermissionKeys: ['thread.workspace.image.upload'] })
    await allowed.settle()
    expect(markerProp(allowed.app, 'page-thread-composer', 'canUploadImages')).toBe(true)
    allowed.app.unmount()

    const denied = mountPage({ globalPermissionKeys: ['thread.answer'] })
    await denied.settle()
    expect(markerProp(denied.app, 'page-thread-composer', 'canUploadImages')).toBe(false)
    denied.app.unmount()
  })
})

/**
 * thread-steer US-007: the WORKSPACE page hands the composer the same turn context as the project page (a running turn,
 * its backend kind, whether a message waits) and relays a waiting message's discard to the controller, which builds the
 * workspace route `/threads/:id/messages/:messageId/discard` from its own `threadPath`.
 */
describe('US-007 thread-steer: pages/threads/[id].vue — composer hint context and message discard', () => {
  test('US-007 AC-3: a running turn on a native thread reaches the composer with its backend kind', async () => {
    const m = mountPage({
      thread: workspaceThread({ backend: { kind: 'native' } }),
      messages: [message({ id: 'm1', seq: 1, status: 'streaming', content: 'working' })],
    })
    await m.settle()

    expect(markerProp(m.app, 'page-thread-composer', 'turnRunning')).toBe(true)
    expect(markerProp(m.app, 'page-thread-composer', 'backendKind')).toBe('native')
    expect(markerProp(m.app, 'page-thread-composer', 'hasWaitingMessage')).toBe(false)
    m.app.unmount()
  })

  test('US-007 AC-4: an ACP thread hands its own backend kind to the composer', async () => {
    const m = mountPage({
      thread: workspaceThread({ backend: { kind: 'acp', agent: 'codex' } }),
      messages: [message({ id: 'm1', seq: 1, status: 'streaming', content: 'working' })],
    })
    await m.settle()

    expect(markerProp(m.app, 'page-thread-composer', 'backendKind')).toBe('acp')
    m.app.unmount()
  })

  test('US-007: a waiting message reaches the composer as hasWaitingMessage without a running turn', async () => {
    const m = mountPage({
      messages: [
        message({ id: 'm1', seq: 1, status: 'complete', content: 'done' }),
        message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', content: 'next please' }),
      ],
    })
    await m.settle()

    expect(markerProp(m.app, 'page-thread-composer', 'hasWaitingMessage')).toBe(true)
    expect(markerProp(m.app, 'page-thread-composer', 'turnRunning')).toBe(false)
    m.app.unmount()
  })

  test('US-007 AC-8: a discard from the transcript posts the workspace discard route and refreshes the messages', async () => {
    const m = mountPage({
      timelineDiscardMarker: true,
      messages: [
        message({ id: 'm1', seq: 1, status: 'complete', content: 'done' }),
        message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', content: 'next please' }),
      ],
    })
    await m.settle()
    const readsBefore = m.paths.filter(path => path === '/threads/t1/messages').length

    const button = byTestId(m.app, 'page-timeline-discard')
    expect(button).toBeDefined()
    if (button === undefined) return
    click(button)
    await m.settle()

    expect(m.posts).toContainEqual({ path: '/threads/t1/messages/m2/discard', body: {} })
    // The transcript is re-read, so the message shows its new `discarded` state.
    expect(m.paths.filter(path => path === '/threads/t1/messages').length).toBeGreaterThan(readsBefore)
    m.app.unmount()
  })

  /**
   * branch fix B5: the workspace discard route declares the GLOBAL `thread.workspace.message.send` key, so the page
   * resolves the viewer's two grants from the scope-less permission read and hands them to the transcript. While those
   * keys are unknown the authority is closed, which is what hides the control.
   */
  test.each([
    [['thread.workspace.message.send'], true, true],
    [['thread.workspace.message.send.own'], false, true],
    [[], false, false],
  ] as const)('B5: the page hands the transcript the global send grants (%j)', async (keys, anyRow, ownRow) => {
    const m = mountPage({ globalPermissionKeys: [...keys] })
    await m.settle()

    expect(markerProp(m.app, 'page-thread-timeline', 'discardAuthority'))
      .toEqual({ userId: 'u1', anyRow, ownRow })
    m.app.unmount()
  })

  /**
   * branch fix B4: the discard route is approval-gated, so a held discard answers the approval request and nothing was
   * discarded. The page names that request, and toasts no error.
   */
  test('B4: a held workspace discard names the approval request and toasts no error', async () => {
    const m = mountPage({
      timelineDiscardMarker: true,
      messages: [message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', content: 'next please' })],
      discardAnswer: () => ({
        id: 'approval-1', permissionKey: 'thread.workspace.message.send', projectId: null, actorType: 'USER',
        actorId: 'u1', onBehalfOfType: null, onBehalfOfId: null, origin: 'rest', redeem: false, requiredMode: 'human',
        status: 'pending', satisfiedBy: null, approverType: null, approverId: null, expiresAt: null, decidedAt: null,
        settledAt: null, createdAt: '2026-12-05T00:00:00.000Z',
      }),
    })
    await m.settle()

    const button = byTestId(m.app, 'page-timeline-discard')
    if (button === undefined) throw new Error('the discard marker never rendered')
    click(button)
    await m.settle()

    expect(m.toasts.successes).toEqual(['fleet.threads.message.discardPendingApproval'])
    expect(m.toasts.errors).toEqual([])
    m.app.unmount()
  })
})

/**
 * thread-responsive-layout US-003: the workspace thread page fills the height its layout hands it (`fillHeight`)
 * exactly as the project page does — a full-width, uncapped flex column whose transcript is the only scroller.
 */
describe('US-003 the workspace thread page fills its column', () => {
  test('AC-2: the root is a full-width flex column that scrolls and is never capped or centred', async () => {
    const m = mountPage()
    try {
      await m.settle()
      const root = byTestId(m.app, 'thread-page')
      if (root === undefined) throw new Error('the page rendered no thread-page root')
      const classes = String(root.props.class ?? '').split(/\s+/).filter(Boolean)
      expect(classes).toEqual(expect.arrayContaining(['flex', 'flex-1', 'flex-col', 'min-h-0', 'overflow-y-auto']))
      expect(classes.filter(name => name.startsWith('max-w-'))).toEqual([])
      expect(classes).not.toContain('mx-auto')
    } finally {
      m.app.unmount()
    }
  })
})
