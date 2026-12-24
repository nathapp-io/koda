import { beforeAll, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { defineComponent, ref } from 'vue'
import type { Ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, enLocale, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { ToastRecorder } from '../helpers/fleet-harness'
import { globalPermissionsStub, projectPermissionsStub } from '../helpers/permission-nav'
import { createThreadController } from '~/lib/thread-controller'
import type { ChatMessageDto, ThreadDetailDto } from '~/lib/thread-types'

/**
 * pr-commands US-017: the "Move to another runner" action of both thread detail pages, and the controller
 * call behind it.
 *
 * AC-1 drives the real controller over a fake `$api`. AC-2 … AC-9 mount the real project page with a
 * stubbed `useThread` (the controller is covered by AC-1 and its own specs) and the REAL permission
 * composable double the rest of the suite uses, so the gate is the one the page computes: the creator
 * needs the own-row `thread.end-session` grant and anybody else the any-row grant. The confirm is the
 * `useConfirm()` double, so the page's own copy and its reload-after-move wiring are what is observed.
 * AC-10 is the same page contract on the personal WORKSPACE thread page, whose gate is the home
 * project's own-row key.
 */

const projectPage = webFile('pages', '[project]', 'threads', '[id].vue')
const workspacePage = webFile('pages', 'threads', '[id]', 'index.vue')

/** The real English copy of one key, so an assertion reads what the browser would render. */
const copy = (key: string): string => {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], enLocale)
  expect(typeof value).toBe('string')
  return value as string
}

/** The phrase AC-6 requires in the confirm body of a REPO thread that may hold unpublished changes. */
const UNPUBLISHED_WARNING = 'stay on the old runner'

const threadDetail = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 'th1',
  kind: 'REPO',
  mode: 'read',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'add-auth',
  title: 'Auth spec',
  createdById: 'u1',
  runnerId: 'r1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/add-auth/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  ...over,
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-1 — the controller's move()
// ─────────────────────────────────────────────────────────────────────────────

interface ControllerHarness {
  move: () => Promise<{ ok: boolean; pendingApproval?: string }>
  get: jest.Mock
  post: jest.Mock
}

/** A controller over a fake API; the stream and the timers are inert because move() never uses them. */
const makeController = (over: { post?: jest.Mock; threadPath?: string } = {}): ControllerHarness => {
  const get = jest.fn(async () => threadDetail({ movable: false }))
  const post = over.post ?? jest.fn(async () => ({}))
  const controller = createThreadController({
    api: { get, post, patch: jest.fn() },
    ...(over.threadPath === undefined ? { slug: 'web', threadId: 'th1' } : { threadId: 'th1', threadPath: over.threadPath }),
    openStream: () => ({ close: () => undefined }),
    setTimer: () => null,
    clearTimer: () => undefined,
    now: () => 0,
  })
  return { move: controller.move, get, post }
}

describe('US-017 AC-1: the thread controller move()', () => {
  test('AC-1: move() posts to the project thread move route', async () => {
    const h = makeController()

    await h.move()

    expect(h.post).toHaveBeenCalledWith('/projects/web/threads/th1/move', {})
  })

  test('AC-1: move() posts to <threadPath>/move on a WORKSPACE thread too', async () => {
    const h = makeController({ threadPath: '/threads/th1' })

    await h.move()

    expect(h.post).toHaveBeenCalledWith('/threads/th1/move', {})
  })

  test('AC-1: a moved thread resolves ok and reloads the detail', async () => {
    const h = makeController()

    const result = await h.move()

    expect(result).toEqual({ ok: true })
    expect(h.get).toHaveBeenCalledWith('/projects/web/threads/th1')
  })

  test('the route is approval-gated: a held move answers the request and moves nothing', async () => {
    const post = jest.fn(async () => ({
      id: 'approval-1',
      permissionKey: 'thread.end-session',
      status: 'pending',
      actorId: 'u1',
      actorType: 'USER',
    }))
    const h = makeController({ post })

    const result = await h.move()

    expect(result).toEqual({ ok: false, pendingApproval: 'approval-1' })
    // Nothing was written, so there is nothing to read back.
    expect(h.get).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-2 … AC-9 — pages/[project]/threads/[id].vue
// ─────────────────────────────────────────────────────────────────────────────

/** A component the spec does not assert on: it renders nothing, so it cannot influence an assertion. */
const inert = (name: string): ReturnType<typeof defineComponent> => defineComponent({ name, setup: () => () => null })

interface MovePage {
  app: Mounted
  move: jest.Mock
  confirm: jest.Mock
  toasts: ToastRecorder
  settle: () => Promise<void>
}

interface MountOptions {
  thread?: Record<string, unknown>
  /** The project-scope keys `/me/permissions?project=web` answers. */
  keys?: readonly string[]
  /** The signed-in caller; the fixture's thread is created by `u1`. */
  userId?: string
  /** What the confirm answers. */
  answer?: boolean
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

/** The `useThread()` contract the page reads, with the one action this story adds. */
const threadController = (detail: ThreadDetailDto, move: jest.Mock, messages: Ref<ChatMessageDto[]>) => ({
  thread: ref(detail),
  messages,
  live: ref(true),
  loading: ref(false),
  transcriptLoading: ref(false),
  loadFailed: ref(false),
  unavailable: ref(false),
  load: jest.fn(async () => undefined),
  loadThread: jest.fn(async () => undefined),
  start: jest.fn(),
  stop: jest.fn(),
  send: jest.fn(async () => ({ ok: true })),
  discardMessage: jest.fn(async () => ({ ok: true })),
  stopTurn: jest.fn(async () => ({ ok: true })),
  endSession: jest.fn(async () => ({ ok: true })),
  answer: jest.fn(async () => ({ ok: true })),
  changeMode: jest.fn(async () => ({ ok: true })),
  decideApproval: jest.fn(async () => ({ ok: true })),
  raiseCap: jest.fn(async () => ({ ok: true })),
  archive: jest.fn(async () => ({ ok: true })),
  publish: jest.fn(async () => ({ ok: true })),
  discard: jest.fn(async () => ({ ok: true })),
  plan: jest.fn(async () => ({ ok: true })),
  run: jest.fn(async () => ({ ok: true })),
  move,
  reloadThread: jest.fn(async () => undefined),
})

/** The page's header/timeline/etc. children: real files that read their own composables are stubbed away. */
const pageChildStubs = (): Record<string, unknown> => {
  const child = inert('StubThreadChild')
  const header = defineComponent({
    name: 'ThreadHeaderMenuStub',
    props: ['actions'],
    emits: ['move'],
    setup(props, { emit }) {
      const open = ref(false)
      return () => {
        const actions = props.actions as { isCreator?: boolean; canManage?: boolean; canMove?: boolean } | undefined
        const showMore = Boolean(actions?.isCreator || actions?.canManage || actions?.canMove)
        return Vue.h('div', { 'data-testid': 'thread-header' }, [
          ...(showMore ? [Vue.h('button', { 'data-testid': 'thread-more', onClick: () => { open.value = !open.value } })] : []),
          ...(open.value && actions?.canMove ? [Vue.h('button', { 'data-testid': 'thread-move', onClick: () => emit('move') }, 'Move to another runner')] : []),
        ])
      }
    },
  })
  return {
    ...uiStubs,
    FleetThreadsThreadHeader: header,
    FleetThreadsThreadPrStatus: child,
    FleetThreadsThreadControls: child,
    FleetThreadsThreadStaleBanner: child,
    FleetThreadsThreadModeControl: child,
    FleetThreadsThreadKodaToolsNotice: child,
    FleetThreadsThreadProjectCodeNotice: child,
    FleetThreadsThreadActionBar: child,
    FleetThreadsThreadQueuedNotice: child,
    FleetThreadsThreadTimeline: child,
    FleetThreadsThreadApprovalCard: child,
    FleetThreadsThreadTodoPanel: child,
    FleetThreadsThreadComposer: child,
    FleetThreadsThreadFlowsPanel: child,
    FleetThreadsThreadSpecPanel: child,
    FleetThreadsThreadStartFlow: child,
    FleetThreadsThreadPreApprovalCard: child,
  }
}

function mountProjectPage(over: MountOptions = {}): MovePage {
  const detail = threadDetail(over.thread)
  const move = jest.fn(async () => ({ ok: true }))
  const confirm = jest.fn(async () => over.answer ?? true)
  const toasts = toastRecorder()
  const messages = ref<ChatMessageDto[]>([])
  const app = mountSfc(projectPage, {
    components: pageChildStubs(),
    globals: {
      definePageMeta: () => undefined,
      useI18n: () => enI18n(),
      useAppToast: () => toasts,
      useRoute: () => ({ params: { project: 'web', id: 'th1' } }),
      useRouter: () => ({ replace: jest.fn(async () => undefined) }),
      useAuth: () => ({ user: ref({ id: over.userId ?? 'u1', email: 'owner@k.t', role: 'MEMBER' }) }),
      useHead: () => undefined,
      useProjectEvents: () => undefined,
      useConfirm: () => ({ confirm, settle: jest.fn(), current: ref(null) }),
      useThread: () => threadController(detail, move, messages),
      useThreadHandoffJobs: () => ({
        jobs: ref({ plan: null, run: null }),
        sync: jest.fn(async () => undefined),
        refreshJob: jest.fn(async () => undefined),
        isHandoffJob: () => false,
      }),
      useFleetDispatchOptions: () => ({
        runners: ref([]),
        repos: ref([]),
        moreRepos: ref(false),
        moreRunners: ref(false),
        profileOptions: ref([]),
        labelOptions: ref([]),
        load: jest.fn(async () => undefined),
        repoName: (id: string) => id,
        runnerName: (id: string | null) => id,
      }),
      useProjectPermissions: () => projectPermissionsStub(over.keys ?? []),
      useThreadFlowStatus: () => ({ status: ref(null) }),
      useThreadPanelState: () => ({ collapsed: ref(false) }),
      useThreadFlowStatusDriver: () => ({ notifyFleetJob: jest.fn(), notifyResync: jest.fn() }),
    },
  })
  return { app, move, confirm, toasts, settle }
}

/** Open the project header overflow menu before selecting Move; workspace keeps its direct button. */
const moveAction = async (app: Mounted): Promise<FakeNode | undefined> => {
  const more = app.one('[data-testid="thread-more"]')
  if (more?.props.onClick) {
    (more.props.onClick as () => void)()
    await Vue.nextTick()
  }
  return app.one('[data-testid="thread-move"]')
}
const selectMove = async (app: Mounted): Promise<void> => {
  const action = await moveAction(app)
  if (action?.props.onClick) (action.props.onClick as () => void)()
}

/** The first `useConfirm().confirm(...)` options object the page asked with. */
const confirmedWith = (confirm: jest.Mock): { title: string; body: string; confirmLabel?: string } =>
  confirm.mock.calls[0][0] as { title: string; body: string; confirmLabel?: string }

const OWN_ROW = ['thread.end-session.own']
const ANY_ROW = ['thread.end-session']

describe('US-017 AC-2 … AC-5: who sees the move action on the project thread page', () => {
  test('AC-2: the creator holding the own-row thread.end-session key sees Move to another runner', async () => {
    const m = mountProjectPage({ thread: { movable: true, createdById: 'u1' }, keys: OWN_ROW, userId: 'u1' })
    await m.settle()

    const action = await moveAction(m.app)
    expect(action).toBeDefined()
    expect(action ? m.app.textOf(action) : '').toBe(copy('fleet.threads.controls.move'))
    expect(action ? m.app.textOf(action) : '').toBe('Move to another runner')
    m.app.unmount()
  })

  test('AC-3: a non-creator holding the any-row thread.end-session key sees the move action', async () => {
    const m = mountProjectPage({ thread: { movable: true, createdById: 'u1' }, keys: ANY_ROW, userId: 'u2' })
    await m.settle()

    expect(await moveAction(m.app)).toBeDefined()
    m.app.unmount()
  })

  test('AC-4: a non-creator whose only grant is the own-row key sees no move action, while the any-row key shows it', async () => {
    // The positive half is in the same test on purpose: an absence assertion alone passes on a page that
    // never renders the control, so it would not exercise the gate this AC is about.
    const ownOnly = mountProjectPage({ thread: { movable: true, createdById: 'u1' }, keys: OWN_ROW, userId: 'u2' })
    await ownOnly.settle()
    expect(await moveAction(ownOnly.app)).toBeUndefined()
    ownOnly.app.unmount()

    const anyRow = mountProjectPage({ thread: { movable: true, createdById: 'u1' }, keys: ANY_ROW, userId: 'u2' })
    await anyRow.settle()
    expect(await moveAction(anyRow.app)).toBeDefined()
    anyRow.app.unmount()
  })

  test('AC-4 (control): a movable thread and no thread.end-session grant at all shows no move action', async () => {
    const m = mountProjectPage({ thread: { movable: true, createdById: 'u2' }, keys: ['thread.archive'], userId: 'u2' })
    await m.settle()

    expect(await moveAction(m.app)).toBeUndefined()
    m.app.unmount()
  })

  test('AC-5: a thread the API answers movable false shows no move action while a movable one shows it', async () => {
    const available = mountProjectPage({ thread: { movable: false }, keys: ANY_ROW, userId: 'u1' })
    await available.settle()
    expect(await moveAction(available.app)).toBeUndefined()
    available.app.unmount()

    // Same viewer, same keys: only the API's answer differs, so the flag is what the gate reads.
    const movable = mountProjectPage({ thread: { movable: true }, keys: ANY_ROW, userId: 'u1' })
    await movable.settle()
    expect(await moveAction(movable.app)).toBeDefined()
    movable.app.unmount()
  })
})

describe('US-017 AC-6 … AC-9: the move action confirms first, then moves', () => {
  test('AC-6: a REPO thread in full mode confirms with the unpublished-changes warning', async () => {
    const m = mountProjectPage({ thread: { kind: 'REPO', mode: 'full', movable: true }, keys: ANY_ROW })
    await m.settle()

    const action = await moveAction(m.app)
    expect(action).toBeDefined()
    ;(action?.props.onClick as () => void)()
    await m.settle()

    expect(m.confirm).toHaveBeenCalledTimes(1)
    const asked = confirmedWith(m.confirm)
    expect(asked.title).toBe(copy('fleet.threads.controls.moveTitle'))
    expect(asked.body).toBe(copy('fleet.threads.controls.moveBodyUnpublished'))
    expect(asked.body).toContain(UNPUBLISHED_WARNING)
    m.app.unmount()
  })

  test('AC-6: a REPO thread in ask mode carries the same warning', async () => {
    const m = mountProjectPage({ thread: { kind: 'REPO', mode: 'ask', movable: true }, keys: ANY_ROW })
    await m.settle()

    await selectMove(m.app)
    await m.settle()

    expect(confirmedWith(m.confirm).body).toBe(copy('fleet.threads.controls.moveBodyUnpublished'))
    m.app.unmount()
  })

  test('AC-7: a PROJECT thread confirms with a body that carries no unpublished-changes warning', async () => {
    const m = mountProjectPage({ thread: { kind: 'PROJECT', mode: 'read', movable: true }, keys: ANY_ROW })
    await m.settle()

    await selectMove(m.app)
    await m.settle()

    const asked = confirmedWith(m.confirm)
    expect(asked.title).toBe(copy('fleet.threads.controls.moveTitle'))
    expect(asked.body).toBe(copy('fleet.threads.controls.moveBody'))
    expect(asked.body).not.toContain(UNPUBLISHED_WARNING)
    m.app.unmount()
  })

  test('AC-7: a REPO thread in read mode has no worktree to warn about either', async () => {
    const m = mountProjectPage({ thread: { kind: 'REPO', mode: 'read', movable: true }, keys: ANY_ROW })
    await m.settle()

    await selectMove(m.app)
    await m.settle()

    expect(confirmedWith(m.confirm).body).toBe(copy('fleet.threads.controls.moveBody'))
    expect(confirmedWith(m.confirm).body).not.toContain(UNPUBLISHED_WARNING)
    m.app.unmount()
  })

  test('AC-8: a confirmed move calls the controller move() once', async () => {
    const m = mountProjectPage({ thread: { movable: true }, keys: ANY_ROW, answer: true })
    await m.settle()

    await selectMove(m.app)
    await m.settle()

    expect(m.confirm).toHaveBeenCalledTimes(1)
    expect(m.move).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('AC-9: a declined confirm never calls move()', async () => {
    const m = mountProjectPage({ thread: { movable: true }, keys: ANY_ROW, answer: false })
    await m.settle()

    await selectMove(m.app)
    await m.settle()

    expect(m.confirm).toHaveBeenCalledTimes(1)
    expect(m.move).not.toHaveBeenCalled()
    m.app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-10 — pages/threads/[id].vue (the personal WORKSPACE thread)
// ─────────────────────────────────────────────────────────────────────────────

function mountWorkspacePage(over: MountOptions = {}): MovePage {
  const detail = threadDetail({ kind: 'WORKSPACE', homeProject: { slug: 'web', name: 'Web' }, ...over.thread })
  const move = jest.fn(async () => ({ ok: true }))
  const confirm = jest.fn(async () => over.answer ?? true)
  const toasts = toastRecorder()
  const messages = ref<ChatMessageDto[]>([])
  const app = mountSfc(workspacePage, {
    components: pageChildStubs(),
    globals: {
      definePageMeta: () => undefined,
      useI18n: () => enI18n(),
      useAppToast: () => toasts,
      useRoute: () => ({ params: { id: 'th1' } }),
      useAuth: () => ({ user: ref({ id: over.userId ?? 'u1', email: 'owner@k.t', role: 'MEMBER' }) }),
      useHead: () => undefined,
      useConfirm: () => ({ confirm, settle: jest.fn(), current: ref(null) }),
      useWorkspaceThread: () => threadController(detail, move, messages),
      useProjectRunnerSummaries: () => ({ runners: ref([]), load: jest.fn(async () => undefined) }),
      // The workspace gate asks the thread's HOME project for the own-row key.
      useProjectPermissionsFor: () => projectPermissionsStub(over.keys ?? []),
      useGlobalPermissions: () => globalPermissionsStub([]),
    },
  })
  return { app, move, confirm, toasts, settle }
}

describe('US-017 AC-10: the personal workspace thread page', () => {
  test('AC-10: a movable thread plus the own-row thread.end-session key renders the move action', async () => {
    const m = mountWorkspacePage({ thread: { movable: true }, keys: OWN_ROW })
    await m.settle()

    const action = await moveAction(m.app)
    expect(action).toBeDefined()
    expect(action ? m.app.textOf(action) : '').toBe('Move to another runner')
    m.app.unmount()
  })

  test('AC-10: an available runner puts no move action on the workspace page', async () => {
    const m = mountWorkspacePage({ thread: { movable: false }, keys: OWN_ROW })
    await m.settle()

    expect(await moveAction(m.app)).toBeUndefined()
    m.app.unmount()
  })

  test('AC-10: without the home-project thread.end-session grant the workspace page shows no move action', async () => {
    const m = mountWorkspacePage({ thread: { movable: true }, keys: [] })
    await m.settle()

    expect(await moveAction(m.app)).toBeUndefined()
    m.app.unmount()
  })

  test('AC-10: a confirmed move on the workspace page calls its controller move()', async () => {
    const m = mountWorkspacePage({ thread: { movable: true }, keys: OWN_ROW, answer: true })
    await m.settle()

    await selectMove(m.app)
    await m.settle()

    expect(m.move).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })
})

// The first mount of each page pays for compiling the real SFC (and the modules it imports) with the
// TypeScript compiler; pay it here with the hook's own budget so the tests keep theirs.
beforeAll(async () => {
  const warm = mountProjectPage({ thread: { movable: true }, keys: ANY_ROW })
  await warm.settle()
  warm.app.unmount()
  const workspace = mountWorkspacePage({ thread: { movable: true }, keys: OWN_ROW })
  await workspace.settle()
  workspace.app.unmount()
}, 60_000)
