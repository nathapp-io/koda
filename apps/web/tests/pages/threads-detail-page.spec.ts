import { beforeAll, describe, test, expect, jest } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Vue from 'vue'
import { ref } from 'vue'
import { createRequire } from 'node:module'
import { createI18n } from 'vue-i18n'
import { mountSfc, webFile, loadSfc, loadSourceModule } from '../helpers/mount-sfc'
import { mockDto } from '../helpers/mock-fixtures'
import type { FakeNode } from '../helpers/mount-sfc'
import { uiStubs, i18nStub, toastRecorder, enI18n } from '../helpers/fleet-harness'
import { ApiError, extractApiError } from '~/composables/useApi'
import { createThreadController } from '~/lib/thread-controller'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type { ChatMessageDto, ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'
import type { FleetRunnerSummary } from '~/lib/fleet-types'
import { permissionSet } from '~/lib/permissions'

/**
 * US-006 AC14-AC15: pages/[project]/threads/[id].vue — the thread detail page.
 *
 * The page is mounted with a stubbed useThread (the controller itself is covered by US-003)
 * but with the REAL ThreadHeader / ThreadTimeline / ThreadMessage components, so the page's
 * wiring — the pieces it hands each component and the running-turn tab title — is what the
 * assertions pin. Assistant content goes through the real markdown chain (mocked marked and
 * isomorphic-dompurify, as tests/lib/markdown.spec.ts does), and the 'Hi there' text is read
 * out of the v-html string with a real HTML parser rather than the fake renderer's tree.
 */

jest.mock('marked', () => {
  function renderMarkdown(input: string): string {
    const md = String(input ?? '')
    return md
      .replace(/^### (.*)$/gm, '<h3>$1</h3>')
      .replace(/^## (.*)$/gm, '<h2>$1</h2>')
      .replace(/^# (.*)$/gm, '<h1>$1</h1>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*]+)\*([^*]|$)/g, '$1<em>$2</em>$3')
      .replace(/!\[([^\]]+)\]\(([^)]+)\)/g, '<img src="$2" alt="$1">')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
      .replace(/^- (.*)$/gm, '<li>$1</li>')
      .replace(/(<li>[^<]*<\/li>\n?)+/g, '<ul>$&</ul>')
      .replace(/^(?!<[a-z])(.*\S.*)$/gm, '<p>$1</p>')
  }
  return { __esModule: true, marked: { parse: (input: string) => renderMarkdown(input) } }
})

jest.mock('isomorphic-dompurify', () => {
  const FORBID_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button'])
  const ALLOWED_URI_REGEXP = /^(?:(?:https?|mailto):|#|\/)/i
  const stripAttrs = ['onerror', 'onload', 'onclick', 'onmouseover', 'style']

  function sanitizeHtml(dirty: string): string {
    let result = String(dirty ?? '')
    for (const tag of FORBID_TAGS) {
      result = result.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), '')
      result = result.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '')
    }
    for (const attr of stripAttrs) {
      result = result.replace(new RegExp(`\\s+${attr}\\s*=\\s*"[^"]*"`, 'gi'), '')
      result = result.replace(new RegExp(`\\s+${attr}\\s*=\\s*'[^']*'`, 'gi'), '')
    }
    result = result.replace(/(href|src)\s*=\s*"([^"]*)"/gi, (_m, attr: string, val: string) => {
      const safe = ALLOWED_URI_REGEXP.test(val) ? val : ''
      return `${attr}="${safe}"`
    })
    result = result.replace(/(href|src)\s*=\s*'([^']*)'/gi, (_m, attr: string, val: string) => {
      const safe = ALLOWED_URI_REGEXP.test(val) ? val : ''
      return `${attr}='${safe}'`
    })
    return result
  }

  return { __esModule: true, default: { sanitize: (dirty: string) => sanitizeHtml(dirty), addHook: jest.fn() } }
})

const requireFromVue = createRequire(require.resolve('vue'))
const compilerDom = requireFromVue('@vue/compiler-dom') as {
  parse: (html: string) => { children: unknown[] }
}

interface HtmlNode {
  type: number
  tag?: string
  children?: HtmlNode[]
  content?: string
}

/** The text of everything the page rendered through v-html (assistant markdown), parsed for real. */
function renderedHtmlText(app: { root: FakeNode }): string {
  const htmls: string[] = []
  const walk = (node: FakeNode): void => {
    if (typeof node.props.innerHTML === 'string') htmls.push(node.props.innerHTML as string)
    node.children.forEach(walk)
  }
  walk(app.root)
  const text = (node: HtmlNode): string =>
    node.type === 2 && node.content !== undefined
      ? node.content
      : (node.children ?? []).map(text).join('')
  return htmls.map(html => (compilerDom.parse(html).children as HtmlNode[]).map(text).join(' ')).join(' ')
}

const pageFile = webFile('pages', '[project]', 'threads', '[id].vue')

/** The committed messages, parsed exactly as the app imports them (a duplicate key is silently dropped). */
const localeMessages = Object.fromEntries(
  (['en', 'zh'] as const).map((locale) => [locale, JSON.parse(readFileSync(join(__dirname, '../../i18n/locales', `${locale}.json`), 'utf-8'))]),
) as Record<'en' | 'zh', { fleet: { threads: { detail: { unavailable?: unknown } } } }>

/**
 * Branch fix B3: the copy is asserted through the installed translator, not a `t` stub. A stub cannot notice
 * that the message is missing from the parsed locale (a second `fleet.threads.detail` object in the same file
 * shadows the first, and JSON keeps only the later one) — the page then renders the raw key.
 */
function realI18n(locale: 'en' | 'zh'): { useI18n: () => { t: (key: string, params?: Record<string, unknown>) => string } } {
  const i18n = createI18n({ legacy: false, locale, fallbackLocale: 'en', messages: localeMessages, missingWarn: false, fallbackWarn: false })
  return { useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {}) }) }
}

/**
 * thread-grow-in-place US-014: one worktree row of the thread page's strip. Its repository is `acme/app` and its
 * branch `feat/<feature>`; the per-checkout state defaults are the ones a fresh checkout has.
 */
const worktree = (over: Record<string, unknown> = {}): ThreadWorktreeDto => ({
  id: 'tw1',
  threadId: 'th1',
  repoId: 'r1',
  repo: 'acme/app',
  feature: 'add-auth',
  baseRef: 'main',
  specPath: '.nax/features/add-auth/spec.md',
  writtenPaths: [],
  publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null,
  specPublished: false,
  lastWrite: null,
  stale: false,
  prUrl: null,
  prNumber: null,
  prError: null,
  prReviewJobId: null,
  prReviewError: null,
  handoff: { plan: null, run: null },
  ...over,
})

/**
 * thread-grow-in-place US-015: a REPO thread's single worktree row. The thread row carries no checkout state any more
 * (`writtenPaths`, `publishedSha`, `specPublished`, `lastWrite`, the PR fields), so the row's repository, branch and
 * spec path are the ones the thread still names; everything per-checkout is the row's own.
 */
const worktreeOf = (thread: ThreadDetailDto): ThreadWorktreeDto => worktree({
  threadId: thread.id,
  repoId: thread.repoId ?? 'r1',
  repo: 'acme/app',
  feature: thread.feature ?? 'add-auth',
  baseRef: thread.baseRef ?? 'main',
  specPath: thread.specPath ?? '',
})

const threadDetail = (over: Record<string, unknown> = {}): ThreadDetailDto => {
  const merged: ThreadDetailDto = {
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
    pendingApprovals: [],
    session: null,
    lastActivityAt: '2026-10-14T00:00:00.000Z',
    createdAt: '2026-10-14T00:00:00.000Z',
    activeJob: null,
    sendRefusal: null,
    handoff: { plan: null, run: null },
    ...over,
  }
  // thread-grow-in-place US-014: a REPO thread carries one worktree row; a PROJECT thread carries the rows the test
  // gave it (none unless it says otherwise).
  if (over.worktrees !== undefined) return merged
  return { ...merged, worktrees: merged.kind === 'REPO' ? [worktreeOf(merged)] : [] }
}

const message = (over: Record<string, unknown> = {}): ChatMessageDto => ({
  id: 'm1',
  seq: 1,
  jobId: 'j1',
  turnId: 't1',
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

/** Handlers of the live stream useThreadMocks opened, newest last. */
const mockStreams: Array<{ onThread: () => void; onResync: () => void }> = []

function realThreadMocks(get: jest.Mock): unknown {
  return loadSourceModule(
    webFile('composables', 'useThreadMocks.ts'),
    { useApi: () => ({ $api: { get } }), useAuth: () => ({ refreshSession: async () => 'ok' }) },
    {
      '~/lib/thread-event-stream': {
        createThreadEventStream: (_url: string, handlers: (typeof mockStreams)[number]) => {
          mockStreams.push(handlers)
          return { close: () => undefined }
        },
      },
    },
  ).useThreadMocks
}

interface CapturedHead {
  title?: unknown
}

/**
 * thread-images US-014: the composer as a marker, rendering the props the page hands it as data attributes. The
 * page's upload wiring (path and permission gate) is what those ACs assert; the composer's own behaviour lives in
 * tests/components/thread-composer-images.spec.ts.
 */
function composerMarker(): unknown {
  return Vue.defineComponent({
    name: 'ComposerMarker',
    props: ['composerState', 'showStop', 'send', 'uploadPath', 'canUploadImages', 'turnRunning', 'backendKind', 'hasWaitingMessage', 'mcpCatalog'],
    setup(props: Record<string, unknown>, { expose }: { expose: (value: Record<string, unknown>) => void }) {
      const draft = ref('')
      expose({ insertQuote: (text: string) => { draft.value = `${draft.value ? `${draft.value}\n\n` : ''}${text}\n\n` } })
      return () => Vue.h('div', [Vue.h('div', {
        'data-testid': 'thread-composer',
        'data-upload-path': String(props.uploadPath ?? ''),
        'data-can-upload-images': String(props.canUploadImages),
        'data-turn-running': String(props.turnRunning),
        'data-backend-kind': String(props.backendKind ?? ''),
        'data-has-waiting-message': String(props.hasWaitingMessage),
        'data-mcp-catalog': JSON.stringify(props.mcpCatalog ?? null),
      }), Vue.h('textarea', { 'data-testid': 'thread-composer-input', value: draft.value })])
    },
  })
}

/**
 * US-013: the spec panel stub. It renders the `flow` slot (where the page places the auto-approve card) and the
 * `bar` slot (the approval bar), and reports the tab the page selected so a test can read it.
 */
function specPanelStub(options: { ask?: boolean } = {}): unknown {
  return Vue.defineComponent({
    name: 'SpecPanelStub',
    props: ['slug', 'thread', 'collapsible', 'collapsed', 'tab', 'repoId', 'rail', 'flowAllRepos'],
    emits: ['ask', 'update:collapsed', 'update:tab', 'update:repoId'],
    setup(props, { slots, emit }) {
      return () => Vue.h('aside', {
        'data-testid': 'thread-spec-panel-marker',
        'data-collapsible': String(props.collapsible),
        'data-collapsed': String(props.collapsed),
        // No tab is no choice yet: the real panel then opens a thread with a spec on Spec.
        'data-tab': String(props.tab ?? 'spec'),
        'data-flow-all-repos': String(props.flowAllRepos ?? false),
        'data-rail-needs-you': String((props.rail as { needsYou?: number } | undefined)?.needsYou ?? ''),
        'data-rail-todo-done': String((props.rail as { todo?: { done: number } | null } | undefined)?.todo?.done ?? ''),
        'data-rail-todo-total': String((props.rail as { todo?: { total: number } | null } | undefined)?.todo?.total ?? ''),
      }, [
        ...(options.ask === true
          ? [Vue.h('button', { 'data-testid': 'spec-ask', onClick: () => emit('ask', '> AC-3') }, 'Ask')]
          : []),
        Vue.h('div', { 'data-testid': 'spec-pinned-slot' }, slots.pinned?.()),
        Vue.h('div', { 'data-testid': 'spec-flow-slot' }, slots.flow?.()),
        Vue.h('div', { 'data-testid': 'spec-bar-slot' }, slots.bar?.()),
      ])
    },
  })
}

function realSpecPanel(): unknown {
  return loadSfc(
    webFile('components', 'fleet', 'threads', 'ThreadSpecPanel.vue'),
    { useI18n: () => enI18n(), useApi: () => ({ $api: { get: jest.fn(async () => []) } }) },
    { '~/lib/thread-markdown': { renderThreadMarkdown: (content: string) => content } },
  )
}

function realApprovalBar(permissionSetStub: unknown): unknown {
  return loadSfc(
    webFile('components', 'fleet', 'threads', 'ThreadSpecApprovalBar.vue'),
    { useI18n: () => enI18n(), useProjectPermissions: () => permissionSetStub, useAuth: () => ({ user: ref({ id: 'u1' }) }) },
    {
      '~/composables/useApi': { useApi: () => ({ $api: { get: jest.fn(async () => []) } }), extractApiError },
      '~/composables/useThreadFlows': { useThreadFlows: () => ({ records: ref([]), load: async () => undefined, recordCreated: () => undefined }) },
    },
  )
}

/**
 * US-013: the spec approval bar stub. Its `started` event is what the page answers with the Flow tab and a follow,
 * and its exposed `focusStart()` is what the page's start-again handler calls once the Flow tab is selected.
 */
function approvalBarStub(state: {
  focusStartResult: boolean
  focusStartCalls: Array<{ tab: unknown }>
  app: () => ReturnType<typeof mountSfc> | undefined
}): unknown {
  return Vue.defineComponent({
    name: 'SpecApprovalBarStub',
    props: ['slug', 'thread', 'publish', 'flowStatus'],
    emits: ['started'],
    setup(props, { expose, emit }) {
      expose({
        focusStart: (): boolean => {
          state.focusStartCalls.push({ tab: state.app()?.one('[data-testid="thread-spec-panel-marker"]')?.props['data-tab'] })
          return state.focusStartResult
        },
      })
      return () => Vue.h('button', {
        'data-testid': 'spec-approval-bar',
        'data-slug': String(props.slug ?? ''),
        'data-flow-kind': String((props.flowStatus as { kind?: string } | null)?.kind ?? ''),
        onClick: () => emit('started', ['f1']),
      }, 'Approve & start flow')
    },
  })
}

/**
 * Mounts the page with a stubbed useThread (US-003 covers the controller) and the real thread
 * components registered under the names the page binds. useHead is captured the same way
 * fleet-approval-badge.spec.ts does, so the running-turn title is observable.
 */
function mountPage(over: {
  thread?: ThreadDetailDto | null
  messages?: ChatMessageDto[]
  runners?: FleetRunnerSummary[]
  job?: Record<string, unknown> | null
  /** The caller's project permission keys (Permissions P1); the archive and mode gates read them. */
  permissions?: string[]
  loadFailed?: boolean
  unavailable?: boolean
  retry?: () => Promise<void>
  creatorId?: string
  viewerId?: string
  permissionPending?: boolean
  /** R3-2: the first transcript read is still pending. */
  transcriptLoading?: boolean
  /** Replaces the page's `useI18n` — the real translator when a test asserts rendered copy (B3). */
  i18n?: () => { t: (key: string, params?: Record<string, unknown>) => string }
  /**
   * thread-images US-014: registers the composer as a marker that renders its own props as data attributes, so the
   * upload wiring is observable without mounting the upload control. Default false keeps the real composer.
   */
  composerMarker?: boolean
  specPanelMarker?: boolean
  panelCollapsed?: boolean
  timelineMarker?: boolean
  followProbe?: boolean
  reviewProbe?: boolean
  answerResult?: ThreadActionResult
  policyStatus?: () => Promise<{ status: string }>
  /** branch fix B4: what the transcript's discard action answers (a held write answers `{ ok: false, pendingApproval }`). */
  discardResult?: ThreadActionResult
  /** web-ux-p1-fixes US-003: the send action the composer's submit reaches (a pending answer names the request). */
  send?: jest.Mock
  confirmResult?: boolean
  /** B7: when set, decideApproval is the real controller's, posting through this mocked transport. */
  apiPost?: jest.Mock
  /**
   * worktree-cleanup US-009: mounts the real ThreadControls (with its archive dialog) instead of the marker, so the
   * page's 409 recovery — reopen the dialog over a fresh detail read — is what a test observes.
   */
  realControls?: boolean
  /** worktree-cleanup US-009: the archive action the controls' confirmation reaches. */
  archive?: jest.Mock
  flowStatus?: Record<string, unknown> | null
  flowRetry?: (...args: unknown[]) => unknown
  /** When set, the page runs the real useThreadMocks over this API read. */
  mocksGet?: jest.Mock
  /** Mounts the real spec panel and approval bar instead of their stubs. */
  realSpecPanel?: boolean
  /** US-013: what the spec approval bar's `focusStart()` answers (the page leaves the panel on the Flow tab either way). */
  focusStartResult?: boolean
} = {}) {
  const thread = ref(over.thread === undefined ? threadDetail({ createdById: over.creatorId ?? 'u1' }) : over.thread)
  const permissionKeys = ref(over.permissions ?? ['thread.archive'])
  const panelCollapsedState = ref(over.panelCollapsed ?? false)
  const permissionPending = ref(over.permissionPending ?? false)
  const permissionSetStub = {
    permissions: Vue.computed(() => permissionPending.value ? permissionSet([]) : permissionSet(permissionKeys.value)),
    pending: permissionPending,
    error: ref<unknown>(null),
    refresh: async (): Promise<void> => undefined,
  }
  const loadFailed = ref(over.loadFailed ?? false)
  const retry = over.retry ?? jest.fn(async () => undefined)
  const messages = ref(over.messages ?? [])
  const transcriptLoading = ref(over.transcriptLoading ?? false)
  const flowStatus = ref(over.flowStatus ?? null)
  const runners = ref(over.runners ?? [])
  let head: CapturedHead = {}
  const jobs = ref({ plan: null, run: over.job as never ?? null })
  const reloadThread = jest.fn(async () => undefined)
  // worktree-cleanup US-009: the archive confirmation reaches this action; a test resolves it with a 409 refusal.
  const archive = over.archive ?? jest.fn(async () => ({ ok: true }))
  const stopHolder = jest.fn(async () => ({ ok: true as const }))
  const refreshJob = jest.fn(async () => undefined)
  // thread-agents-modes US-012: the page binds the mode control and the approval cards to these two controller actions.
  const changeMode = jest.fn(async () => ({ ok: true }))
  const decisionResult = over.answerResult ?? { ok: true }
  const stubDecide = jest.fn(async () => decisionResult)
  const answer = jest.fn(async () => over.answerResult ?? { ok: true })
  const follow = jest.fn()
  const answerResults: Array<Promise<unknown>> = []
  let decisionReturn: ThreadActionResult | undefined
  const decideApproval = over.apiPost === undefined ? stubDecide : jest.fn(createThreadController({
    api: { get: jest.fn(async () => ({})), post: over.apiPost, patch: jest.fn() },
    slug: 'web', threadId: 'th1',
    openStream: () => ({ close: () => undefined }), setTimer: () => null, clearTimer: () => undefined, now: () => 0,
  }).decideApproval)
  // thread-steer US-007: the transcript's Discard control runs this controller action.
  const discardMessage = jest.fn(async () => over.discardResult ?? { ok: true })
  // web-ux-p1-fixes US-003: the page's onSend reaches this action (a pending answer names the request).
  const send = over.send ?? jest.fn(async (): Promise<ThreadActionResult> => ({ ok: true }))
  // The page surfaces every answer through the toast: a refusal as an error, a held discard as the request it names.
  const toasts = toastRecorder()
  const useThreadHandoffJobs = jest.fn(() => ({ jobs, sync: jest.fn(async () => undefined), refreshJob, isHandoffJob: (id: string) => id === 'r1' || id === 'j-handoff' }))
  const useProjectEvents = jest.fn()
  const notifyFleetJob = jest.fn()
  const notifyResync = jest.fn()
  const flowDriver = jest.fn(() => ({ notifyFleetJob, notifyResync }))
  // US-013: the page refreshes the shared flow status after the approval bar reports a start.
  const refreshFlowStatus = jest.fn(async () => undefined)
  // US-013: the approval bar's focusStart(); the page answers start-again with it once the Flow tab is selected.
  const focusStartCalls: Array<{ tab: unknown }> = []
  const mountedRef: { app?: ReturnType<typeof mountSfc> } = {}
  // The real thread components under both the contract names (explicit imports) and the Nuxt
  // auto-import names a sub-directory component receives, so the page's wiring is what a test sees.
  const header = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadHeader.vue'), { useI18n: over.i18n ?? (() => i18nStub()) })
  const timeline = over.followProbe
    ? Vue.defineComponent({
      inheritAttrs: false,
      setup(_props, { attrs, expose }) {
        expose({ follow })
        return () => Vue.h('div', { 'data-testid': 'timeline-follow-probe' }, [
          Vue.h('button', {
            'data-testid': 'timeline-answer-probe',
            onClick: () => {
              const handler = attrs.onAnswer as ((requestId: string, text: string) => unknown) | undefined
              const result = handler?.('q1', 'answer')
              answerResults.push(Promise.resolve(result))
              return result
            },
          }),
        ])
      },
    })
    : over.timelineMarker
      ? { props: ['imageBasePath', 'questionElsewhere'], template: '<div data-testid="page-timeline-image-path" :data-image-base-path="imageBasePath"><span data-testid="page-timeline-question-elsewhere" :data-question-elsewhere="String(questionElsewhere)" /></div>' }
      : loadSfc(webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue'), { useI18n: () => i18nStub() })
  const threadMessage = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadMessage.vue'), { useI18n: () => i18nStub() })
  const toolChip = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadToolChip.vue'), { useI18n: () => i18nStub() })
  const questionCard = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadQuestionCard.vue'), { useI18n: () => i18nStub() })
  const jobCard = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadJobCard.vue'), { useI18n: () => i18nStub() })
  // US-008: the project-code notice is mounted by the page itself, so the real component (not a
  // stub) is what AC-6 asserts on.
  const projectCodeNotice = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadProjectCodeNotice.vue'), { useI18n: () => enI18n() })
  // US-012: the mode control and the approval cards are the page's own children, mounted for real.
  const modeControl = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadModeControl.vue'), { useI18n: () => enI18n() })
  const approvalCard = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadApprovalCard.vue'), { useI18n: () => enI18n() }, {
    '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: over.policyStatus ?? jest.fn(async () => ({ status: 'pending' })), approvalRequestsVersion: ref(0) }) },
  })
  const reviewPanel = over.reviewProbe
    ? Vue.defineComponent({
      props: { decide: { type: Function, required: true } },
      setup(props) {
        return () => Vue.h('button', {
          'data-testid': 'review-decision-probe',
          onClick: async () => { decisionReturn = await (props.decide as (id: string, decision: 'allow') => Promise<ThreadActionResult>)('r1', 'allow') },
        })
      },
    })
    : loadSfc(webFile('components', 'fleet', 'threads', 'ThreadReview.vue'), { useI18n: () => enI18n() })
  const needsYouPanel = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadNeedsYou.vue'), { useI18n: () => enI18n() })
  const composer = over.composerMarker === true ? composerMarker() : loadSfc(webFile('components', 'fleet', 'threads', 'ThreadComposer.vue'), { useI18n: () => enI18n() })
  const queuedNotice = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadQueuedNotice.vue'), { useI18n: () => i18nStub() })
  // thread-grow-in-place US-014: the page renders one row per worktree inside the strip, through the real row and the
  // real action bar, so a PROJECT thread's creator sees the row's own Publish, Discard, Plan and Run.
  const stripGlobals = { useI18n: () => enI18n() }
  const worktreeStrip = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadWorktreeStrip.vue'), stripGlobals)
  const worktreeRow = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadWorktreeRow.vue'), stripGlobals)
  const actionBar = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadActionBar.vue'), stripGlobals)
  const app = mountSfc(pageFile, {
    components: {
      ...uiStubs,
      FleetThreadsThreadProjectCodeNotice: projectCodeNotice,
      FleetThreadsThreadQueuedNotice: queuedNotice,
      ThreadModeControl: modeControl,
      FleetThreadsThreadModeControl: modeControl,
      ThreadApprovalCard: approvalCard,
      FleetThreadsThreadReview: reviewPanel,
      FleetThreadsThreadApprovalCard: approvalCard,
      ThreadHeader: header,
      FleetThreadsThreadHeader: header,
      FleetThreadsThreadPrStatus: { props: ['prErrorDetail'], template: '<div data-testid="page-pr-error-detail" :data-detail="prErrorDetail" />' },
      FleetThreadsThreadFlowsPanel: { props: ['slug', 'threadId'], template: '<aside data-testid="thread-flows-panel" :data-slug="slug" :data-thread-id="threadId" />' },
      FleetThreadsThreadSpecPanel: over.realSpecPanel === true ? realSpecPanel() : specPanelStub({ ask: over.specPanelMarker === true }),
      FleetThreadsThreadStartFlow: { props: ['slug', 'thread'], template: '<aside data-testid="thread-start-flow" :data-slug="slug" :data-thread-id="thread.id" />' },
      FleetThreadsThreadStartMission: { props: ['slug', 'thread'], template: '<aside data-testid="thread-start-mission" :data-slug="slug" :data-thread-id="thread.id" :data-kind="thread.kind" />' },
      FleetThreadsThreadPreApprovalCard: { props: ['slug', 'thread'], emits: ['changed'], template: '<button data-testid="thread-preapproval-card" :data-slug="slug" :data-thread-id="thread.id" @click="$emit(\'changed\')" />' },
      FleetThreadsThreadSpecApprovalBar: over.realSpecPanel === true ? realApprovalBar(permissionSetStub) : approvalBarStub({
        focusStartResult: over.focusStartResult ?? true,
        focusStartCalls,
        app: () => mountedRef.app,
      }),
      FleetThreadsThreadControls: over.realControls === true
        ? loadSfc(webFile('components', 'fleet', 'threads', 'ThreadControls.vue'), { useI18n: over.i18n ?? (() => i18nStub()) })
        : { props: ['maxCostUsd', 'variant'], template: '<div data-testid="thread-controls" :data-variant="variant"><span data-testid="page-controls" :data-max-cost="maxCostUsd" /></div>' },
      ThreadControls: over.realControls === true
        ? loadSfc(webFile('components', 'fleet', 'threads', 'ThreadControls.vue'), { useI18n: over.i18n ?? (() => i18nStub()) })
        : { props: ['maxCostUsd'], template: '<div data-testid="page-controls" :data-max-cost="maxCostUsd" />' },
      FleetThreadsThreadComposer: composer,
      FleetThreadsThreadNeedsYou: needsYouPanel,
      FleetThreadsThreadTodoPanel: loadSfc(webFile('components', 'fleet', 'threads', 'ThreadTodoPanel.vue'), { useI18n: () => enI18n() }),
      FleetThreadsThreadFlowStrip: { props: ['slug', 'status', 'retry'], emits: ['start-again', 'retry-step', 'open-flow-tab', 'needs-you'], template: '<div v-if="status" data-testid="thread-flow-strip"><button data-testid="strip-retry" :data-allowed="String(retry && retry.allowed)" @click="$emit(\'retry-step\')" /><button data-testid="strip-start-again" @click="$emit(\'start-again\', { flowId: \'f1\', repoId: \'r1\' })" /><button data-testid="strip-open-flow-tab" @click="$emit(\'open-flow-tab\')" /><button data-testid="strip-needs-you" @click="$emit(\'needs-you\')" /></div>' },
      ErrorState: { emits: ['retry'], template: '<section data-testid="thread-load-error"><button data-testid="thread-retry" @click="$emit(\'retry\')">retry</button></section>' },
      LoadingState: { template: '<section data-testid="thread-loading" />' },
      ThreadTimeline: timeline,
      FleetThreadsThreadTimeline: timeline,
      ThreadMessage: threadMessage,
      FleetThreadsThreadMessage: threadMessage,
      ThreadToolChip: toolChip,
      FleetThreadsThreadToolChip: toolChip,
      ThreadQuestionCard: questionCard,
      FleetThreadsThreadQuestionCard: questionCard,
      ThreadJobCard: jobCard,
      FleetThreadsThreadJobCard: jobCard,
      ThreadWorktreeStrip: worktreeStrip,
      FleetThreadsThreadWorktreeStrip: worktreeStrip,
      ThreadWorktreeRow: worktreeRow,
      FleetThreadsThreadWorktreeRow: worktreeRow,
      ThreadActionBar: actionBar,
      FleetThreadsThreadActionBar: actionBar,
    },
    globals: {
      definePageMeta: () => undefined,
      useI18n: over.i18n ?? (() => i18nStub()),
      useAppToast: () => toasts,
      useRoute: () => ({ params: { project: 'web', id: 'th1' } }),
      useAuth: () => ({ user: ref({ id: over.viewerId ?? 'u1', email: 'owner@k.t', role: 'MEMBER' }) }),
      useConfirm: () => ({ confirm: async () => over.confirmResult ?? true }),
      useThread: () => ({
        transcriptLoading,
        thread,
        messages,
        loadFailed,
        unavailable: ref(over.unavailable ?? false),
        loadThread: retry,
        live: ref(true),
        load: jest.fn(async () => undefined),
        start: jest.fn(),
        stop: jest.fn(),
        reloadThread,
        stopHolder,
        send,
        answer,
        changeMode,
        decideApproval,
        discardMessage,
        archive,
      }),
      useThreadHandoffJobs,
      useProjectEvents,
      useThreadFlowStatus: () => ({ status: flowStatus, refresh: refreshFlowStatus }),
      useThreadPanelState: () => ({ collapsed: panelCollapsedState }),
      useThreadFlowStatusDriver: flowDriver,
      ...(over.flowRetry ? { useFlowRetry: over.flowRetry } : {}),
      useHead: (value: unknown) => {
        Vue.watchEffect(() => {
          head = (typeof value === 'function' ? value() : value) as CapturedHead
        })
      },
      useFleetDispatchOptions: () => ({
        runners,
        load: jest.fn(async () => undefined),
        repos: ref([]),
        moreRepos: ref(false),
        moreRunners: ref(false),
        profileOptions: ref([]),
        labelOptions: ref([]),
        repoName: (id: string) => id,
        runnerName: (id: string | null) => id,
      }),
      // Permissions P1 US-007: the page's archive-any control follows `thread.archive`; US-012 adds
      // the three mode keys the REPO mode control is limited to.
      useProjectPermissions: () => permissionSetStub,
      ...(over.mocksGet === undefined ? {} : { useThreadMocks: realThreadMocks(over.mocksGet) }),
    },
  })
  mountedRef.app = app
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  return { app, messages, transcriptLoading, flowStatus, settle, head: (): CapturedHead => head, useProjectEvents, flowDriver, notifyFleetJob, notifyResync, reloadThread, stopHolder, send, answer, follow, answerResults, lastAnswer: (): Promise<unknown> | undefined => answerResults.at(-1), decisionReturn: (): ThreadActionResult | undefined => decisionReturn, refreshJob, jobs, useThreadHandoffJobs, changeMode, decideApproval, discardMessage, toasts, thread, loadFailed, permissionKeys, permissionPending, archive, refreshFlowStatus, focusStartCalls, panelCollapsed: panelCollapsedState }
}

/** The resolved title useHead received: `title` may be a value or a function. */
function headTitle(head: CapturedHead): unknown {
  return typeof head.title === 'function' ? (head.title as () => unknown)() : head.title
}

/**
 * Branch fix B9: the first mount compiles the real page and every child SFC it renders. Pay that one-time cost in
 * a warm-up with its own budget instead of racing the default five-second test timeout under the repo gate's load.
 */
beforeAll(async () => {
  const warm = mountPage({ thread: threadDetail({ kind: 'PROJECT', worktrees: [] }) })
  try {
    await warm.settle()
  } finally {
    warm.app.unmount()
  }
}, 60_000)

describe('US-004 page-level following', () => {
  const geometry = (page: ReturnType<typeof mountPage>, top: number, height = 900, client = 700): FakeNode => {
    const node = page.app.one('[data-testid="thread-page"]')
    expect(node).toBeDefined()
    ;(node as FakeNode).scrollTop = top
    ;(node as FakeNode).scrollHeight = height
    ;(node as FakeNode).clientHeight = client
    return node as FakeNode
  }

  test('AC-1: first non-empty transcript load follows the page scroller', async () => {
    const page = mountPage({ transcriptLoading: true })
    const root = geometry(page, 0, 900)
    page.transcriptLoading.value = false
    page.messages.value = [message()]
    await page.settle()
    expect(root.scrollTop).toBe(root.scrollHeight)
    page.app.unmount()
  })

  test('AC-2: later transcript messages do not move a reader who scrolled up', async () => {
    const page = mountPage({ transcriptLoading: true })
    const root = geometry(page, 0, 900)
    page.messages.value = [message()]
    page.transcriptLoading.value = false
    await page.settle()
    root.scrollTop = 0
    page.messages.value = [...page.messages.value, message({ id: 'm2', seq: 2 })]
    await page.settle()
    expect(root.scrollTop).toBe(0)
    page.app.unmount()
  })

  test('AC-3: send resolution follows the page scroller', async () => {
    const page = mountPage({ permissions: ['thread.message.send'] })
    const root = geometry(page, 0)
    await page.settle()
    expect(typeAndEnter(page.app, 'hello')).toBe(true)
    await page.settle()
    expect(root.scrollTop).toBe(root.scrollHeight)
    page.app.unmount()
  })

  test("AC-4: approval bar started follows the page scroller", async () => {
    const page = mountPage({ thread: threadDetail({ worktrees: [worktree({ latestSpecVersion: 1, latestSpecSha256: 'a'.repeat(64) })] }), specPanelMarker: true })
    const root = geometry(page, 0)
    await page.settle()
    const bar = page.app.one('[data-testid="spec-approval-bar"]')
    expect(bar).toBeDefined()
    ;(bar?.props.onClick as (() => void) | undefined)?.()
    await page.settle()
    expect(root.scrollTop).toBe(root.scrollHeight)
    page.app.unmount()
  })

  test('AC-5: answering a question follows the page scroller', async () => {
    const page = mountPage({ followProbe: true })
    const root = geometry(page, 0)
    await page.settle()
    const answerButton = page.app.one('[data-testid="timeline-answer-probe"]')
    ;(answerButton?.props.onClick as (() => unknown) | undefined)?.()
    await page.settle()
    expect(root.scrollTop).toBe(root.scrollHeight)
    page.app.unmount()
  })

  test('AC-6: deciding an approval follows the page scroller', async () => {
    const page = mountPage({ reviewProbe: true, thread: threadDetail({ pendingApprovals: [approval()] }) })
    const root = geometry(page, 0)
    await page.settle()
    const decision = page.app.one('[data-testid="review-decision-probe"]')
    await (decision?.props.onClick as (() => Promise<void>) | undefined)?.()
    await page.settle()
    expect(root.scrollTop).toBe(root.scrollHeight)
    page.app.unmount()
  })

  test('AC-7: delayed flow strip follows only when previously near the bottom', async () => {
    const page = mountPage()
    const root = geometry(page, 200, 900, 700)
    page.flowStatus.value = { kind: 'running' }
    await Vue.nextTick()
    root.scrollHeight = 1000
    await page.settle()
    expect(root.scrollTop).toBe(1000)
    page.app.unmount()
  })

  test('AC-8: delayed flow strip preserves a reader more than 48px from bottom', async () => {
    const page = mountPage()
    const root = geometry(page, 100, 900, 700)
    page.flowStatus.value = { kind: 'running' }
    await Vue.nextTick()
    root.scrollHeight = 1000
    await page.settle()
    expect(root.scrollTop).toBe(100)
    page.app.unmount()
  })
})

describe('US-011 composer placement and own-action following', () => {
  const isDescendant = (node: FakeNode | undefined, ancestor: FakeNode): boolean => {
    let current = node?.parent ?? null
    while (current !== null) {
      if (current === ancestor) return true
      current = current.parent
    }
    return false
  }

  test('AC-3: REPO thread-mode is inside the composer', async () => {
    const m = mountPage({ thread: threadDetail({ kind: 'REPO' }) })
    await m.settle()
    const composer = m.app.one('[data-testid="thread-composer"]')
    const mode = m.app.one('[data-testid="thread-mode"]')
    expect(composer).toBeDefined()
    expect(mode).toBeDefined()
    expect(isDescendant(mode, composer as FakeNode)).toBe(true)
    m.app.unmount()
  })

  test('AC-4: WORKSPACE thread has no thread-mode in the composer', async () => {
    const m = mountPage({ thread: threadDetail({ kind: 'WORKSPACE', repoId: null }) })
    await m.settle()
    expect(m.app.one('[data-testid="thread-composer"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-mode"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-8: a refused send follows the timeline after the send resolves', async () => {
    const send = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, error: new Error('refused') }))
    const m = mountPage({ followProbe: true, permissions: ['thread.message.send'], send })
    await m.settle()
    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()
    expect(m.follow).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('AC-9: after onDecideApproval resolves, the timeline is followed', async () => {
    const m = mountPage({ followProbe: true, reviewProbe: true, answerResult: { ok: true }, thread: threadDetail({ pendingApprovals: [approval()] }) })
    await m.settle()
    const button = m.app.one('[data-testid="review-decision-probe"]')
    expect(button).toBeDefined()
    await (button?.props.onClick as (() => Promise<void>) | undefined)?.()
    expect(m.follow).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('AC-10: after onAnswer resolves, the timeline is followed', async () => {
    const m = mountPage({ followProbe: true, answerResult: { ok: true } })
    await m.settle()
    const button = m.app.one('[data-testid="timeline-answer-probe"]')
    expect(button).toBeDefined()
    const result = await (button?.props.onClick as () => unknown | undefined)?.()
    expect(result).toBeUndefined()
    await m.settle()
    expect(m.answer).toHaveBeenCalledWith('q1', 'answer')
    expect(m.follow).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('AC-11: approval refusal still follows after decision settles', async () => {
    const error = new Error('decision refused')
    const m = mountPage({ followProbe: true, reviewProbe: true, answerResult: { ok: false, error }, thread: threadDetail({ pendingApprovals: [approval()] }) })
    await m.settle()
    await (m.app.one('[data-testid="review-decision-probe"]')?.props.onClick as (() => Promise<void>) | undefined)?.()
    expect(m.follow).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('AC-12: answer refusal still follows while onAnswer resolves void', async () => {
    const m = mountPage({ followProbe: true, answerResult: { ok: false, error: new Error('answer refused') } })
    await m.settle()
    const result = await (m.app.one('[data-testid="timeline-answer-probe"]')?.props.onClick as (() => unknown) | undefined)?.()
    expect(result).toBeUndefined()
    await m.lastAnswer()
    await m.settle()
    expect(m.answer).toHaveBeenCalledTimes(1)
    expect(m.follow).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('AC-13: send refusal without approval keeps its page error toast', async () => {
    const error = new Error('send refused')
    const send = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, error }))
    const m = mountPage({ permissions: ['thread.message.send'], send })
    await m.settle()
    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()
    expect(m.toasts.errors).toEqual([extractApiError(error)])
    m.app.unmount()
  })

  test('AC-14: answer refusal without approval keeps its page error toast', async () => {
    const error = new Error('answer refused')
    const m = mountPage({ followProbe: true, answerResult: { ok: false, error } })
    await m.settle()
    await (m.app.one('[data-testid="timeline-answer-probe"]')?.props.onClick as (() => unknown) | undefined)?.()
    await m.lastAnswer()
    await m.settle()
    expect(m.toasts.errors).toEqual([extractApiError(error)])
    m.app.unmount()
  })

  test('AC-15: approval decision forwards the controller result unchanged', async () => {
    const result: ThreadActionResult = { ok: false, error: new Error('approval refused') }
    const m = mountPage({ reviewProbe: true, answerResult: result, thread: threadDetail({ pendingApprovals: [approval()] }) })
    await m.settle()
    await (m.app.one('[data-testid="review-decision-probe"]')?.props.onClick as (() => Promise<void>) | undefined)?.()
    expect(m.decisionReturn()).toBe(result)
    m.app.unmount()
  })

  test('AC-16: approval decision refusal does not add a page error toast', async () => {
    const m = mountPage({ reviewProbe: true, answerResult: { ok: false, error: new Error('approval refused') }, thread: threadDetail({ pendingApprovals: [approval()] }) })
    await m.settle()
    await (m.app.one('[data-testid="review-decision-probe"]')?.props.onClick as (() => Promise<void>) | undefined)?.()
    expect(m.toasts.errors).toEqual([])
    m.app.unmount()
  })
})

describe('US-010 spec panel placement and Ask interactions', () => {
  const withSpec = () => threadDetail({ worktrees: [worktree({ latestSpecVersion: 1, latestSpecSha256: 'a'.repeat(64) })] })

  test('AC-4: with the sheet closed, exactly one spec panel is mounted', async () => {
    const page = mountPage({ thread: withSpec(), specPanelMarker: true })
    // #702 W-M2: the side panel mounts once the page knows the screen is wide, one tick after mount.
    await Vue.nextTick()
    expect(page.app.find('[data-testid="thread-spec-panel-marker"]')).toHaveLength(1)
    page.app.unmount()
  })

  test('#702 W-M2: on a narrow screen no side panel is mounted; the sheet holds the only one', async () => {
    const host = globalThis as { window?: unknown }
    const original = host.window
    const listeners: Array<(event: { matches: boolean }) => void> = []
    host.window = {
      ...(typeof original === 'object' && original !== null ? original : {}),
      matchMedia: () => ({ matches: false, addEventListener: (_: string, fn: (event: { matches: boolean }) => void) => { listeners.push(fn) }, removeEventListener: () => undefined }),
    }
    try {
      const page = mountPage({ thread: withSpec(), specPanelMarker: true })
      await Vue.nextTick()
      expect(page.app.find('[data-testid="thread-spec-panel-marker"]')).toHaveLength(0)

      await click(page.app, '[data-testid="thread-spec-open"]')
      const sheet = page.app.one('[data-testid="thread-spec-sheet"]')
      expect(page.app.find('[data-testid="thread-spec-panel-marker"]', sheet)).toHaveLength(1)
      expect(page.app.find('[data-testid="thread-spec-panel-marker"]')).toHaveLength(1)

      // Widening the window mounts the side panel once the sheet is closed.
      listeners.forEach((fn) => fn({ matches: true }))
      await click(page.app, '[data-testid="thread-spec-close"]')
      expect(page.app.find('[data-testid="thread-spec-panel-marker"]')).toHaveLength(1)
      page.app.unmount()
    } finally {
      host.window = original
    }
  })

  test('AC-5: opening the sheet mounts exactly one spec panel inside its dialog', async () => {
    const page = mountPage({ thread: withSpec(), specPanelMarker: true })
    await click(page.app, '[data-testid="thread-spec-open"]')
    const sheet = page.app.one('[data-testid="thread-spec-sheet"]')
    expect(page.app.find('[data-testid="thread-spec-panel-marker"]')).toHaveLength(1)
    expect(sheet).toBeDefined()
    expect(page.app.find('[data-testid="thread-spec-panel-marker"]', sheet)).toHaveLength(1)
    page.app.unmount()
  })
  const click = async (app: ReturnType<typeof mountPage>['app'], selector: string) => {
    const node = app.one(selector)
    expect(node).toBeDefined()
    const onClick = node?.props.onClick
    expect(typeof onClick).toBe('function')
    ;(onClick as (() => void) | undefined)?.()
    await Vue.nextTick()
  }

  test('desktop with a stored spec renders it beside the conversation; no spec has no panel or opener', async () => {
    const withPanel = mountPage({ thread: withSpec(), specPanelMarker: true })
    await Vue.nextTick()
    try {
      const root = withPanel.app.one('[data-testid="thread-page"]')
      const panel = withPanel.app.one('[data-testid="thread-spec-panel-marker"]')
      expect(root?.props.class).toContain('lg:flex-row')
      expect(panel?.props.class).toContain('lg:flex')
      expect(panel?.props.class).toContain('lg:w-[32rem]')
      expect(panel?.props['data-collapsible']).toBe('')
      expect(panel?.props['data-collapsed']).toBe('false')
      expect(withPanel.app.one('[data-testid="thread-flows-panel"]')).toBeUndefined()
      expect(withPanel.app.one('[data-testid="thread-start-flow"]')).toBeDefined()

      const noSpec = mountPage({ specPanelMarker: true })
      try {
        expect(noSpec.app.one('[data-testid="thread-spec-panel-marker"]')).toBeUndefined()
        expect(noSpec.app.one('[data-testid="thread-spec-open"]')).toBeUndefined()
      } finally { noSpec.app.unmount() }
    } finally { withPanel.app.unmount() }
  })

  test('US-003 AC-10: a collapsed wide panel uses the rail width at the wide breakpoint', async () => {
    const page = mountPage({ thread: withSpec(), specPanelMarker: true, panelCollapsed: true })
    await Vue.nextTick()
    try {
      const panel = page.app.one('[data-testid="thread-spec-panel-marker"]')
      expect(panel?.props.class).toContain('lg:w-24')
      expect(panel?.props.class).not.toContain('lg:w-11')
      expect(panel?.props.class).not.toContain('lg:w-[32rem]')
    } finally { page.app.unmount() }
  })

  test('#697: a refusal-only worktree makes the panel and opener available', async () => {
    const refused = worktree({
      repoId: 'r1',
      specRefusal: { reason: 'unreadable', bytes: null, at: '2026-12-19T08:00:00.000Z' },
    })
    const page = mountPage({ thread: threadDetail({ worktrees: [refused] }), specPanelMarker: true })
    await Vue.nextTick()
    try {
      expect(page.app.one('[data-testid="thread-spec-panel-marker"]')).toBeDefined()
      expect(page.app.one('[data-testid="thread-spec-open"]')).toBeDefined()
    } finally { page.app.unmount() }
  })

  test('narrow Spec opener starts closed, opens the sheet, Ask appends into draft and closes it, and close dismisses it', async () => {
    const page = mountPage({ thread: withSpec(), specPanelMarker: true, composerMarker: true })
    try {
      expect(page.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()
      await click(page.app, '[data-testid="thread-spec-open"]')
      expect(page.app.one('[data-testid="thread-spec-sheet"]')).toBeDefined()
      // W-M5: the sheet is the project's modal Dialog (radix: role, aria-modal, Escape, focus move and return) with a title.
      expect(page.app.one('[data-testid="thread-spec-sheet"]')?.props['data-stub']).toBe('dialog-content')
      expect(page.app.one('[data-stub="dialog-title"]')).toBeDefined()
      await click(page.app, '[data-testid="spec-ask"]')
      await Vue.nextTick()
      expect(page.app.one('[data-testid="thread-composer-input"]')?.props.value).toBe('> AC-3\n\n')
      // W-M2: Ask dismissed the sheet, so the quote is not left behind a full-screen overlay.
      expect(page.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()
      await click(page.app, '[data-testid="thread-spec-open"]')
      expect(page.app.one('[data-testid="thread-spec-sheet"]')).toBeDefined()
      await click(page.app, '[data-testid="thread-spec-close"]')
      expect(page.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()
    } finally { page.app.unmount() }
  })
})

describe('US-016 published PR error detail wiring', () => {
  test('passes detail from lastWrite.pr to the status component', () => {
    const page = mountPage({ thread: threadDetail({ worktrees: [worktree({ lastWrite: {
      kind: 'published', jobId: 'w1', at: '2026-10-14T00:00:00.000Z', sha: 'abc1234', paths: [], ignored: [],
      pr: { error: 'pr_failed', detail: 'runner output https://example.test/error' },
    } })] }) })
    expect(page.app.one('[data-testid="page-pr-error-detail"]')?.props['data-detail']).toBe('runner output https://example.test/error')
    page.app.unmount()
  })
})

describe('US-005 project composer effective send grants', () => {
  const composerStateFrom = (m: ReturnType<typeof mountPage>) => {
    const input = m.app.one('[data-testid="thread-composer-input"]')
    return {
      canSend: input !== undefined && input.props.disabled !== true,
      reason: input === undefined ? 'readOnly' : null,
    }
  }

  test('AC-1: any-row send grant enables a non-creator project composer', async () => {
    const m = mountPage({ creatorId: 'u2', viewerId: 'u1', permissions: ['thread.message.send'] })
    expect(composerStateFrom(m)).toEqual({ canSend: true, reason: null })
    m.app.unmount()
  })

  test('AC-2: own-only send grant does not enable a non-creator project composer', async () => {
    const m = mountPage({ creatorId: 'u2', viewerId: 'u1', permissions: ['thread.message.send.own'] })
    expect(composerStateFrom(m)).toEqual({ canSend: false, reason: 'readOnly' })
    m.app.unmount()
  })

  test('AC-3: own-only send grant enables the creator project composer', async () => {
    const m = mountPage({ permissions: ['thread.message.send.own'] })
    expect(composerStateFrom(m)).toEqual({ canSend: true, reason: null })
    m.app.unmount()
  })

  test.each([
    ['missing', []],
    ['loading', ['thread.message.send']],
  ])('AC-4: %s send grants keep creator composer read-only', async (_label, permissions) => {
    const m = mountPage({ permissions, permissionPending: _label === 'loading' })
    expect(composerStateFrom(m)).toEqual({ canSend: false, reason: 'readOnly' })
    m.app.unmount()
  })

  test('AC-5: composer reactively enables when an effective grant arrives', async () => {
    const m = mountPage({ permissions: [], permissionPending: true })
    expect(composerStateFrom(m)).toEqual({ canSend: false, reason: 'readOnly' })
    m.permissionKeys.value = ['thread.message.send.own']
    m.permissionPending.value = false
    await Vue.nextTick()
    expect(composerStateFrom(m)).toEqual({ canSend: true, reason: null })
    m.app.unmount()
  })
})

describe('Live turn controls', () => {
  test.each([
    [['thread.stop.own'], true],
    [['thread.message.send'], false],
  ] as const)('shows Stop according to its own permission (%j)', (keys, visible) => {
    const m = mountPage({ messages: [message({ status: 'streaming' })], permissions: [...keys] })
    expect(Boolean(m.app.one('[data-testid="thread-stop"]'))).toBe(visible)
    m.app.unmount()
  })

  test.each([
    ['u2', 'u1', ['thread.answer'], true],
    ['u2', 'u1', ['thread.answer.own'], false],
    ['u1', 'u2', ['thread.answer'], false],
    ['u1', null, ['thread.answer'], false],
  ] as const)('uses the live requester and answer grant (creator %s, requester %s, keys %j)', (creator, requester, keys, visible) => {
    const m = mountPage({ thread: threadDetail({
      createdById: creator,
      activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: requester },
      pendingQuestion: { text: 'Continue?', requestId: 'q1' },
    }), permissions: [...keys] })
    expect(Boolean(m.app.one('[data-testid="thread-answer-input"]'))).toBe(visible)
    m.app.unmount()
  })
})

describe('US-003 project-thread load recovery', () => {
  test.each([403, 404])('AC-1/AC-2: a %i response shows the same unavailable state without private detail', async () => {
    const m = mountPage({ thread: null, unavailable: true })
    expect(m.app.one('[role="status"]')).toBeDefined()
    expect(m.app.text()).toContain('fleet.threads.detail.unavailable')
    expect(m.app.text()).not.toContain('Auth spec')
    expect(m.app.text()).not.toContain('thread-timeline')
    m.app.unmount()
  })

  test('B3: both locales carry the unavailable copy and the page renders it through the real translator', () => {
    const rendered = (['en', 'zh'] as const).map((locale) => {
      const expected = localeMessages[locale].fleet.threads.detail.unavailable
      // A duplicate `fleet.threads.detail` object in the file shadows the earlier one, and the parse keeps
      // only the later object — so the key is absent from the messages the app actually imports.
      expect(typeof expected).toBe('string')
      const m = mountPage({ thread: null, unavailable: true, i18n: realI18n(locale).useI18n })
      const notice = m.app.one('[role="status"]')
      const text = notice ? m.app.textOf(notice) : m.app.text()
      m.app.unmount()
      return { locale, text, expected }
    })

    expect(rendered.map(({ text }) => text)).toEqual(rendered.map(({ expected }) => expected))
    expect(rendered[0].text).not.toBe('fleet.threads.detail.unavailable')
  })

  test('AC-3/AC-4: a transient failure has a visible retry which renders recovered detail and clears the failure', async () => {
    const holder: { current?: ReturnType<typeof mountPage> } = {}
    const retry = jest.fn(async () => {
      if (holder.current === undefined) return
      holder.current.thread.value = threadDetail({ title: 'Recovered thread' })
      holder.current.loadFailed.value = false
    })
    const m = mountPage({ thread: null, loadFailed: true, retry })
    holder.current = m
    const button = m.app.one('[data-testid="thread-retry"]')
    expect(button).toBeDefined()
    if (button?.props.onClick) (button.props.onClick as () => void)()
    await m.settle()
    expect(retry).toHaveBeenCalledTimes(1)
    expect(m.app.text()).toContain('Recovered thread')
    expect(m.app.one('[data-testid="thread-load-error"]')).toBeUndefined()
    m.app.unmount()
  })
})

describe('US-008 project Start now permission and interaction', () => {
  const queued = (createdById: string) => threadDetail({
    queuedTurn: { jobId: 'queued-job', queuedAt: '', verdict: 'no_fit', reasons: [{ runnerName: 'wk', reason: 'busy', runnerId: 'r1', holders: [{ id: 'holder-thread', title: 'Holder', jobId: 'holder-job', turnId: 'holder-turn', createdById }] }] },
  })

  test('AC-1: an own-row stop grant exposes Start now for the viewer-created holder', () => {
    const m = mountPage({ thread: queued('u1'), permissions: ['thread.stop.own'] })
    expect(m.app.find('button').some(button => m.app.textOf(button).includes('fleet.threads.queued.startNow'))).toBe(true)
    m.app.unmount()
  })

  test('AC-2: an own-row stop grant does not expose Start now for another creator holder', () => {
    const m = mountPage({ thread: queued('u2'), permissions: ['thread.stop.own'] })
    expect(m.app.find('button').some(button => m.app.textOf(button).includes('fleet.threads.queued.startNow'))).toBe(false)
    m.app.unmount()
  })

  test('AC-3: Start now confirms then stops the holder by id, job and turn', async () => {
    const m = mountPage({ thread: queued('u1'), permissions: ['thread.stop.own'], confirmResult: true })
    const button = m.app.find('button').find(node => m.app.textOf(node).includes('fleet.threads.queued.startNow'))
    expect(button).toBeDefined()
    if (button?.props.onClick) (button.props.onClick as () => void)()
    await m.settle()
    expect(m.stopHolder).toHaveBeenCalledWith('holder-thread', 'holder-job', 'holder-turn')
    m.app.unmount()
  })

  test('AC-7: any-row stop permission preserves the manager affordance for another creator holder', () => {
    const m = mountPage({ thread: queued('u2'), permissions: ['thread.stop'] })
    expect(m.app.find('button').some(button => m.app.textOf(button).includes('fleet.threads.queued.startNow'))).toBe(true)
    m.app.unmount()
  })
})

describe('US-004 flow strip page integration', () => {
  const running = { flowId: 'f1', repoId: 'r1', feature: 'x', kind: 'running', stages: [], nextStage: null, currentStep: 'PLAN', currentJobId: null, stepStartedAt: null, spentUsd: '0', costCapUsd: '1', stopReason: null, stopDetail: null, prNumber: null, questionCount: 0, liveCount: 1, endedAt: null, retryJobId: null, retryBlocked: null }
  const pageEvents = (m: ReturnType<typeof mountPage>) => m.useProjectEvents.mock.calls[0]?.[1] as { onFleetJob: (event: { jobId: string }) => void; onResync: () => void }

  test('AC-9: project page forwards flow status to the worktree strip', async () => {
    const m = mountPage({ thread: threadDetail({ worktrees: [worktree({ repoId: 'r1', specPublished: true })] }), flowStatus: running })
    await m.settle()
    expect(m.app.one('[data-testid="thread-action-flow"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-action-plan"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-12: strip is between Todo and composer when no spec worktree exists', () => {
    const m = mountPage({ thread: threadDetail({ kind: 'PROJECT', worktrees: [], todos: { source: 'tool', updatedAt: '', items: [{ text: 'x', status: 'pending' }] } }), flowStatus: running })
    const ids: string[] = []
    const walk = (node: FakeNode): void => { const id = node.props['data-testid']; if (typeof id === 'string') ids.push(id); node.children.forEach(walk) }
    walk(m.app.root)
    expect(ids.indexOf('thread-todo-panel')).toBeLessThan(ids.indexOf('thread-flow-strip'))
    expect(ids.indexOf('thread-flow-strip')).toBeLessThan(ids.indexOf('thread-composer'))
    m.app.unmount()
  })
  test('the strip retries the offered job of this stop, and the status is read again', async () => {
    const retry = jest.fn(async () => undefined)
    const flowRetry = jest.fn((..._args: unknown[]) => ({ view: ref({ allowed: true, busy: false, held: false, requestId: null }), retry }))
    const m = mountPage({ thread: threadDetail(), flowRetry,
      flowStatus: { ...running, kind: 'stopped', stopReason: 'step_failed', endedAt: '2026-01-01T00:00:00Z', retryJobId: 'j9', retryBlocked: null } })
    const [slug, target, reload] = flowRetry.mock.calls[0] as [string, () => unknown, () => Promise<unknown>]
    expect([slug, target()]).toEqual(['web', { flowId: 'f1', jobId: 'j9', stoppedAt: '2026-01-01T00:00:00Z' }])
    const button = m.app.one('[data-testid="strip-retry"]')
    expect(button?.props['data-allowed']).toBe('true')
    ;(button?.props.onClick as () => void)()
    expect(retry).toHaveBeenCalledTimes(1)
    await reload()
    expect(m.refreshFlowStatus).toHaveBeenCalledTimes(1)
    m.flowStatus.value = running
    expect(target()).toBeNull()
    m.app.unmount()
  })
  test('AC-13: non-handoff fleet job events notify the flow driver', () => {
    const m = mountPage()
    pageEvents(m).onFleetJob({ jobId: 'ordinary-job' })
    expect(m.notifyFleetJob).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })
  test('AC-14: resync notifies the flow driver', () => {
    const m = mountPage()
    pageEvents(m).onResync()
    expect(m.notifyResync).toHaveBeenCalledTimes(1)
    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })
  test('AC-15: driver receives slug, thread id and controller messages', () => {
    const m = mountPage()
    expect(m.flowDriver).toHaveBeenCalledWith('web', 'th1', m.messages)
    m.app.unmount()
  })
  test('AC-17: handoff job still reloads thread after notifying the driver', () => {
    const m = mountPage()
    pageEvents(m).onFleetJob({ jobId: 'j-handoff' })
    expect(m.notifyFleetJob).toHaveBeenCalledTimes(1)
    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    expect(m.refreshJob).toHaveBeenCalledWith('j-handoff')
    m.app.unmount()
  })
})

describe('US-004 queued-turn notice and refresh', () => {
  test('AC-6: project thread page renders queued-turn notice', async () => {
    const m = mountPage({ thread: threadDetail({ queuedTurn: { jobId: 'j', queuedAt: '', verdict: 'no_fit', reasons: [] } }) })
    expect(m.app.one('[data-testid="thread-queued-notice"]')).toBeDefined()
    m.app.unmount()
  })

  test('AC-8, AC-9, AC-11: polls queued detail, stops when queue ends, and cleans up on unmount', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const m = mountPage({ thread: threadDetail({ activeJob: { id: 'j', state: 'QUEUED' } }) })
    await m.settle()
    m.reloadThread.mockImplementationOnce(async () => { m.thread.value = threadDetail({ activeJob: null }) })
    await jest.advanceTimersByTimeAsync(30_000)
    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    await Vue.nextTick()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    m.thread.value = threadDetail({ activeJob: { id: 'j', state: 'QUEUED' } })
    await Vue.nextTick()
    m.app.unmount()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    jest.useRealTimers()
  })
})

describe('US-002: project thread conversation ordering and cap wiring', () => {
  test('AC-6: controls precede the timeline, and conversation precedes flow panels', async () => {
    const m = mountPage()
    const ids: string[] = []
    const walk = (node: FakeNode): void => {
      const id = node.props['data-testid']
      if (typeof id === 'string') ids.push(id)
      node.children.forEach(walk)
    }
    walk(m.app.root)
    expect(ids.indexOf('page-controls')).toBeLessThan(ids.indexOf('thread-timeline'))
    expect(ids.indexOf('thread-timeline')).toBeLessThan(ids.indexOf('thread-composer'))
    for (const panel of ['thread-flows-panel', 'thread-start-flow', 'thread-preapproval-card']) {
      expect(ids.indexOf('thread-composer')).toBeLessThan(ids.indexOf(panel))
    }
    m.app.unmount()
  })

  test('AC-7: passes the project thread maxCostUsd to controls', async () => {
    const m = mountPage({ thread: threadDetail({ maxCostUsd: '0.5' }) })
    expect(m.app.one('[data-testid="page-controls"]')?.props['data-max-cost']).toBe('0.5')
    m.app.unmount()
  })

  test('US-010 AC-11: exactly one ThreadControls instance is rendered inside the header', async () => {
    const m = mountPage()
    const controls = m.app.find('[data-testid="thread-controls"]')
    const header = m.app.one('[data-testid="thread-header"]')
    expect(controls).toHaveLength(1)
    expect(header).toBeDefined()
    const containsControls = (node: FakeNode): boolean => node.props['data-testid'] === 'thread-controls' || node.children.some(containsControls)
    expect(header ? containsControls(header) : false).toBe(true)
    m.app.unmount()
  })
})

describe('US-020 project MCP catalog wiring', () => {
  const catalog = { docs: { at: '2026-01-01T00:00:00.000Z', resources: [], prompts: [] } }

  test('AC-1: a native thread passes its session catalog to the composer', async () => {
    const m = mountPage({
      composerMarker: true,
      thread: threadDetail({ session: { jobId:'j1', state:'live', resumed:false, contextReset:false, reason:null, at:'', mcpCatalog:catalog } }),
    })
    await m.settle()
    expect(JSON.parse(String(m.app.one('[data-testid="thread-composer"]')?.props['data-mcp-catalog']))).toEqual(catalog)
    m.app.unmount()
  })

  test('AC-2: an ACP thread does not pass its session catalog to the composer', async () => {
    const m = mountPage({
      composerMarker: true,
      thread: threadDetail({
        backend: { kind:'acp', agent:'codex' },
        session: { jobId:'j1', state:'live', resumed:false, contextReset:false, reason:null, at:'', mcpCatalog:catalog },
      }),
    })
    await m.settle()
    expect(JSON.parse(String(m.app.one('[data-testid="thread-composer"]')?.props['data-mcp-catalog']))).toBeNull()
    m.app.unmount()
  })
})

describe('US-007 AC-6: thread mission start integration', () => {
  test.each(['REPO', 'PROJECT'] as const)('passes a %s thread into the mission component', (kind) => {
    const m = mountPage({ thread: threadDetail({ kind, repoId: kind === 'REPO' ? 'r1' : null }) })
    const component = m.app.one('[data-testid="thread-start-mission"]')
    expect(component?.props['data-thread-id']).toBe('th1')
    expect(component?.props['data-kind']).toBe(kind)
    m.app.unmount()
  })
})

describe('US-006 AC14-AC15: pages/[project]/threads/[id].vue', () => {
  test('US-009 AC-14..15: mounts Start flow with the project slug and loaded thread', async () => {
    const loaded = threadDetail({ id: 'loaded-thread' })
    const m = mountPage({ thread: loaded })
    const start = m.app.one('[data-testid="thread-start-flow"]')
    expect(start?.props['data-slug']).toBe('web')
    expect(start?.props['data-thread-id']).toBe('loaded-thread')
    m.app.unmount()
  })

  test('US-011 AC-12..14: mounts pre-approval card with loaded props and reloads on changed', async () => {
    const loaded = threadDetail({ id: 'loaded-thread' })
    const m = mountPage({ thread: loaded })
    const card = m.app.one('[data-testid="thread-preapproval-card"]')
    expect(card?.props['data-slug']).toBe('web')
    expect(card?.props['data-thread-id']).toBe('loaded-thread')
    expect(card?.props.onClick).toBeDefined()
    if (card?.props.onClick) (card.props.onClick as () => void)()
    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('US-010 AC-10: mounts the flow panel for the current project and thread', async () => {
    const m = mountPage()
    const panel = m.app.one('[data-testid="thread-flows-panel"]')
    expect(panel?.props['data-slug']).toBe('web')
    expect(panel?.props['data-thread-id']).toBe('th1')
    m.app.unmount()
  })

  test('US-015 AC-6: project page passes the project-scoped image endpoint to ThreadTimeline', async () => {
    const m = mountPage({ timelineMarker: true })
    expect(m.app.one('[data-testid="page-timeline-image-path"]')?.props['data-image-base-path']).toBe('/projects/web/threads/th1/images')
    m.app.unmount()
  })

  test('AC14: with a stubbed useThread holding t and one assistant message Hi there, ThreadHeader shows the title Auth spec and ThreadTimeline shows Hi there', async () => {
    const m = mountPage({ messages: [message({ content: 'Hi there' })] })
    await m.settle()

    expect(m.app.text()).toContain('Auth spec')
    expect(renderedHtmlText(m.app)).toContain('Hi there')
    m.app.unmount()
  })

  test('R3-2: while the first transcript read is pending the page shows a loading state, not an empty timeline', async () => {
    const m = mountPage({ transcriptLoading: true })
    await m.settle()

    expect(m.app.text()).toContain('Auth spec')
    expect(m.app.one('[data-testid="thread-transcript-loading"]')).toBeDefined()
    m.app.unmount()
  })

  test('R3-2: once messages are present the timeline shows even if the first read has not settled', async () => {
    const m = mountPage({ transcriptLoading: true, messages: [message({ content: 'Hi there' })] })
    await m.settle()

    expect(m.app.one('[data-testid="thread-transcript-loading"]')).toBeUndefined()
    expect(renderedHtmlText(m.app)).toContain('Hi there')
    m.app.unmount()
  })

  test('US-005 AC-11: a fleet event for a handoff job reloads the thread', async () => {
    const m = mountPage()
    const handlers = m.useProjectEvents.mock.calls[0]?.[1] as { onFleetJob: (event: { jobId: string }) => void }
    handlers.onFleetJob({ jobId: 'r1' })
    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    expect(m.refreshJob).toHaveBeenCalledWith('r1')
    m.app.unmount()
  })

  test('US-005 AC-12: an unrelated fleet event is ignored', async () => {
    const m = mountPage()
    const handlers = m.useProjectEvents.mock.calls[0]?.[1] as { onFleetJob: (event: { jobId: string }) => void }
    handlers.onFleetJob({ jobId: 'zz' })
    expect(m.reloadThread).not.toHaveBeenCalled()
    expect(m.refreshJob).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('US-005 AC-13: project stream resync reloads the thread', async () => {
    const m = mountPage()
    const handlers = m.useProjectEvents.mock.calls[0]?.[1] as { onResync: () => void }
    handlers.onResync()
    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('US-005 AC-14: the loaded RUN detail renders its workflow outcome in the thread card', async () => {
    const run = { id: 'r1', state: 'RUNNING', queuedAt: '2026-10-14T00:00:00.000Z', costSpentUsd: '0', workflow: { runId: 'n1', outcome: 'draft', workflowPassed: false, reasons: [], openItems: [] } }
    const m = mountPage({
      thread: threadDetail({
        handoff: { plan: null, run: { jobId: 'r1', state: 'RUNNING', stateReason: null } },
        worktrees: [worktree({ handoff: { plan: null, run: { jobId: 'r1', state: 'RUNNING', stateReason: null } } })],
      }),
      job: run,
    })
    await m.settle()
    expect(m.app.one('[data-testid="thread-job-card-outcome"]')).toBeDefined()
    expect(m.app.text()).toContain('fleet.jobs.workflow.outcome.draft')
    m.app.unmount()
  })

  test('AC15: the page sets the document title to • Auth spec while a held message is streaming', async () => {
    const m = mountPage({ messages: [message({ status: 'streaming' })] })
    await m.settle()

    expect(headTitle(m.head())).toBe('• Auth spec')
    m.app.unmount()
  })

  test('US-008 AC-6: a PROJECT thread whose live session reports projectCodeUnavailableOn renders the project-code notice', async () => {
    const m = mountPage({
      thread: threadDetail({
        kind: 'PROJECT',
        session: {
          jobId: 'j1', state: 'live', resumed: false, contextReset: false, reason: null, at: '',
          projectCodeUnavailableOn: 'wk-mac',
        },
      }),
    })
    await m.settle()

    const notice = m.app.one('[data-testid="thread-project-code-notice"]')
    expect(notice).toBeDefined()
    expect(notice === undefined ? null : m.app.textOf(notice)).toContain('wk-mac')
    m.app.unmount()
  })
})
/**
 * thread-agents-modes US-012 AC-5, AC-10: the page's mode control and session approvals.
 *
 * The mode control is offered on a REPO thread always and on a PROJECT thread once the viewer holds a mode key
 * (thread-grow-in-place US-015); a WORKSPACE thread has no checkout and never shows it. Full follows
 * `thread.mode.full`. Approvals are a separate list from `pendingQuestion` and the assistant `pendingActions`: one
 * card per `pendingApprovals` entry, rendered by the page itself, decided through the controller.
 */

/** The permission keys a REPO thread's mode control is limited to (US-005), plus the decision key of its approvals. */
const MODE_KEYS = ['thread.archive', 'thread.cap.update', 'thread.mode.ask', 'thread.mode.full', 'thread.answer']

const approval = (over: Record<string, unknown> = {}) => ({
  requestId: 'req1',
  tool: 'bash',
  summary: 'Run the migration',
  command: 'bun run db:migrate',
  reason: 'The schema changed',
  expiresAt: '2099-10-14T10:10:00.000Z',
  ...over,
})

describe('US-012 AC-5, AC-10: pages/[project]/threads/[id].vue — mode control and approvals', () => {
  test('AC-5: a REPO thread renders ThreadModeControl', async () => {
    const m = mountPage({ thread: threadDetail({ kind: 'REPO' }), permissions: MODE_KEYS })
    await m.settle()

    expect(m.app.one('[data-testid="thread-mode"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-mode-ask"]')).toBeDefined()
    m.app.unmount()
  })

  // thread-grow-in-place US-015: a PROJECT thread takes the same three modes as a REPO thread, so the control is
  // offered once the viewer holds a key for one of them — and never on a WORKSPACE thread, which has no checkout.
  test('US-015 AC-1: a PROJECT thread renders ThreadModeControl when the viewer holds a mode key', async () => {
    const m = mountPage({
      thread: threadDetail({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, mode: 'ask' }),
      permissions: MODE_KEYS,
    })
    await m.settle()

    const control = m.app.one('[data-testid="thread-mode"]')
    expect(control).toBeDefined()
    expect(m.app.one('[data-testid="thread-mode-ask"]')?.props.disabled).toBe(false)
    expect(m.app.one('[data-testid="thread-mode-full"]')?.props.disabled).toBe(false)
    m.app.unmount()
  })

  test('US-015 AC-1 (control): a PROJECT thread without a mode key offers no control at all', async () => {
    const m = mountPage({
      thread: threadDetail({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null }),
      permissions: ['thread.archive'],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-mode"]')).toBeUndefined()
    m.app.unmount()
  })

  test('US-015 AC-2: a WORKSPACE thread renders no ThreadModeControl', async () => {
    // The same keys that show the control on a PROJECT thread (the positive half keeps this test honest: an absence
    // assertion alone passes on a page that never renders the control).
    const m = mountPage({
      thread: threadDetail({ kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, homeProject: { slug: 'web', name: 'Web' } }),
      permissions: MODE_KEYS,
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-mode"]')).toBeUndefined()
    expect(m.app.one('[data-testid="thread-mode-ask"]')).toBeUndefined()
    m.app.unmount()

    const project = mountPage({
      thread: threadDetail({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null }),
      permissions: MODE_KEYS,
    })
    await project.settle()
    expect(project.app.one('[data-testid="thread-mode"]')).toBeDefined()
    project.app.unmount()
  })

  test('AC-5 (permissions): Full is disabled on the page when the caller lacks thread.mode.full', async () => {
    const m = mountPage({
      thread: threadDetail({ kind: 'REPO' }),
      permissions: ['thread.cap.update', 'thread.mode.ask'],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-mode-full"]')?.props.disabled).toBe(true)
    expect(m.app.one('[data-testid="thread-mode-ask"]')?.props.disabled).toBe(false)
    m.app.unmount()
  })

  test("F1: the default developer's own-row grants let the creator switch to Read and Ask, but not Full", async () => {
    // thread.cap.update is granted as `.own`, so an any-row check would hide Read from the thread's own creator — the
    // API allows it (creator + target key), and so must the control.
    const m = mountPage({
      thread: threadDetail({ kind: 'REPO', createdById: 'u1', mode: 'ask' }),
      permissions: ['thread.cap.update.own', 'thread.mode.ask'],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-mode-read"]')?.props.disabled).toBe(false)
    expect(m.app.one('[data-testid="thread-mode-ask"]')?.props.disabled).toBe(false)
    expect(m.app.one('[data-testid="thread-mode-full"]')?.props.disabled).toBe(true)
    m.app.unmount()
  })

  test("F1: another creator's thread offers no mode without the any-row thread.cap.update authority", async () => {
    const m = mountPage({
      thread: threadDetail({ kind: 'REPO', createdById: 'u2' }),
      permissions: ['thread.mode.ask', 'thread.cap.update.own'],
    })
    await m.settle()

    for (const mode of ['read', 'ask', 'full']) {
      expect(m.app.one(`[data-testid="thread-mode-${mode}"]`)?.props.disabled).toBe(true)
    }
    m.app.unmount()
  })

  test("F1: the any-row cap authority offers Read and Ask on another creator's thread", async () => {
    const m = mountPage({
      thread: threadDetail({ kind: 'REPO', createdById: 'u2' }),
      permissions: ['thread.cap.update', 'thread.mode.ask'],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-mode-read"]')?.props.disabled).toBe(false)
    expect(m.app.one('[data-testid="thread-mode-ask"]')?.props.disabled).toBe(false)
    expect(m.app.one('[data-testid="thread-mode-full"]')?.props.disabled).toBe(true)
    m.app.unmount()
  })

  test('AC-10: the page renders one ThreadApprovalCard per pendingApprovals entry', async () => {
    const m = mountPage({
      thread: threadDetail({
        activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval(), approval({ requestId: 'req2', tool: 'write_file', summary: 'Write docs/plan.md' })],
      }),
      permissions: MODE_KEYS,
    })
    await m.settle()

    const cards = m.app.find('[data-testid="thread-approval"]')
    expect(cards).toHaveLength(2)
    expect(m.app.text()).toContain('bun run db:migrate')
    expect(m.app.text()).toContain('Write docs/plan.md')
    m.app.unmount()
  })

  test('AC-10 (empty): no approval card is rendered when pendingApprovals is empty', async () => {
    const m = mountPage({ thread: threadDetail({ activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [] }), permissions: MODE_KEYS })
    await m.settle()

    expect(m.app.find('[data-testid="thread-approval"]')).toHaveLength(0)
    m.app.unmount()
  })

  test('US-012 gate: a creator without thread.answer sees the request but no decision controls', async () => {
    const m = mountPage({
      thread: threadDetail({ activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval()] }),
      // The creator's role lacks the decision key: the card renders read-only (the API refuses anyway).
      permissions: ['thread.cap.update', 'thread.mode.ask', 'thread.mode.full'],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-approval"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-approval-approve"]')).toBeUndefined()
    expect(m.app.one('[data-testid="thread-approval-awaiting"]')).toBeDefined()
    m.app.unmount()
  })

  // Branch fix B4: the API authorizes the live session's REQUESTER with creator-or-any-row `thread.answer`, so an
  // any-row holder who started the ask turn in somebody else's thread must get the decision controls too.
  test('B4: a non-creator holding the any-row thread.answer sees the decision controls', async () => {
    const m = mountPage({
      thread: threadDetail({ createdById: 'u2', activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval()] }),
      permissions: ['thread.answer'],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-approval"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-approval-approve"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-approval-deny"]')).toBeDefined()
    m.app.unmount()
  })

  test('B4: a non-creator holding only the own-row thread.answer sees no decision controls', async () => {
    const m = mountPage({
      thread: threadDetail({ createdById: 'u2', activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval()] }),
      // `own` means "my threads", so another creator's pending request stays read-only for this viewer.
      permissions: ['thread.answer.own'],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-approval"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-approval-approve"]')).toBeUndefined()
    expect(m.app.one('[data-testid="thread-approval-awaiting"]')).toBeDefined()
    m.app.unmount()
  })

  test('B4: the thread creator with the own-row thread.answer still decides', async () => {
    const m = mountPage({
      thread: threadDetail({ createdById: 'u1', activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval()] }),
      permissions: ['thread.answer.own'],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-approval-approve"]')).toBeDefined()
    m.app.unmount()
  })

  test('US-012 wiring: Approve on a card reaches the controller action with its request id', async () => {
    const m = mountPage({ thread: threadDetail({ activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval({ requestId: 'req-9' })] }), permissions: MODE_KEYS })
    await m.settle()

    const approve = m.app.one('[data-testid="thread-approval-approve"]')
    expect(approve).toBeDefined()
    if (approve !== undefined) (approve.props.onClick as () => void)()
    await m.settle()

    expect(m.decideApproval).toHaveBeenCalledWith('req-9', 'allow')
    m.app.unmount()
  })

  test('B7: Trust on a complete review reaches the controller with the request id and the exact grant', async () => {
    const webReview = { readCount: 2, incomplete: false, reads: [{ seq: 1, title: 'A', url: 'https://example.com/1' }, { seq: 2, title: 'B', url: 'https://example.com/2' }] }
    const m = mountPage({ thread: threadDetail({ activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval({ requestId: 'req-t', tool: 'web_fetch', webExposure: true, webReview })] }), permissions: MODE_KEYS })
    await m.settle()

    const trust = m.app.one('[data-testid="thread-approval-trust"]')
    expect(trust).toBeDefined()
    if (trust !== undefined) (trust.props.onClick as () => void)()
    await m.settle()

    expect(m.decideApproval).toHaveBeenCalledWith('req-t', 'allow', { grant: 'until-next-read', throughReadCount: 2 })
    m.app.unmount()
  })

  test('B7: Trust posts the exact grant to the encoded project approval URL', async () => {
    const apiPost = jest.fn(async () => ({}))
    const webReview = { readCount: 2, incomplete: false, reads: [{ seq: 1, title: 'A', url: 'https://example.com/1' }, { seq: 2, title: 'B', url: 'https://example.com/2' }] }
    const m = mountPage({ apiPost, thread: threadDetail({ activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval({ requestId: 'req/t 1', tool: 'web_fetch', webExposure: true, webReview })] }), permissions: MODE_KEYS })
    await m.settle()

    const trust = m.app.one('[data-testid="thread-approval-trust"]')
    if (trust !== undefined) (trust.props.onClick as () => void)()
    await m.settle()

    expect(apiPost).toHaveBeenCalledWith('/projects/web/threads/th1/approvals/req%2Ft%201', { decision: 'allow', webTrust: { grant: 'until-next-read', throughReadCount: 2 } })
    m.app.unmount()
  })

  test('B7: bulk approval through ThreadReview posts decision-only bodies', async () => {
    const apiPost = jest.fn(async () => ({}))
    const m = mountPage({ apiPost, thread: threadDetail({ activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval({ requestId: 'a1' }), approval({ requestId: 'a2' })] }), permissions: MODE_KEYS })
    await m.settle()

    const all = m.app.one('[data-testid="review-all"]')
    expect(all).toBeDefined()
    if (all !== undefined) (all.props.onClick as () => void)()
    await m.settle()
    const confirm = m.app.one('[data-testid="review-confirm"]')
    expect(confirm).toBeDefined()
    if (confirm !== undefined) (confirm.props.onClick as () => void)()
    await m.settle()

    expect(apiPost).toHaveBeenCalledWith('/projects/web/threads/th1/approvals/a1', { decision: 'allow' })
    expect(apiPost).toHaveBeenCalledWith('/projects/web/threads/th1/approvals/a2', { decision: 'allow' })
    m.app.unmount()
  })

  // Branch fix B3 (review round 2): the reloaded thread carries the runner's outcome for the decision, so the page shows
  // the refusal and keeps the request decidable instead of leaving it marked queued with both buttons disabled.
  test('B3: a pending request whose decision the runner rejected renders the rejection and stays decidable', async () => {
    const m = mountPage({
      thread: threadDetail({
        activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' }, pendingApprovals: [approval({ delivery: { decision: 'allow', result: 'rejected', detail: 'expired', at: '2026-10-14T10:00:00.000Z' } })],
      }),
      permissions: MODE_KEYS,
    })
    await m.settle()

    const rejected = m.app.one('[data-testid="thread-approval-rejected"]')
    expect(rejected).toBeDefined()
    expect(rejected === undefined ? '' : m.app.textOf(rejected)).toBe('The runner did not apply the decision: expired')
    expect(m.app.one('[data-testid="thread-approval-queued"]')).toBeUndefined()
    expect(m.app.one('[data-testid="thread-approval-approve"]')?.props.disabled).toBe(false)
    m.app.unmount()
  })

  test('US-012 wiring: choosing Ask reaches the controller mode action', async () => {
    const m = mountPage({ thread: threadDetail({ kind: 'REPO', mode: 'read' }), permissions: MODE_KEYS })
    await m.settle()

    const ask = m.app.one('[data-testid="thread-mode-ask"]')
    expect(ask).toBeDefined()
    if (ask !== undefined) (ask.props.onClick as () => void)()
    await m.settle()

    expect(m.changeMode).toHaveBeenCalledWith('ask')
    m.app.unmount()
  })
})

/**
 * thread-images US-014 AC-10, AC-12: the project page's composer upload wiring.
 *
 * The composer uploads to the project-scoped route and only when the viewer holds `thread.image.upload` in that
 * project — the same key `POST /projects/:slug/thread-images` declares, and never an `.own` variant (the key is not
 * ownable). The marker composer renders both values, so the gate is asserted as a prop rather than inferred from a
 * missing button.
 */
describe('US-014 AC-10, AC-12: pages/[project]/threads/[id].vue — composer image wiring', () => {
  test('AC-10: the composer receives the project image upload path', async () => {
    const m = mountPage({ composerMarker: true, permissions: ['thread.archive', 'thread.image.upload'] })
    await m.settle()

    expect(m.app.one('[data-testid="thread-composer"]')?.props['data-upload-path']).toBe('/projects/web/thread-images')
    m.app.unmount()
  })

  test('AC-12: a viewer without thread.image.upload is told it cannot upload images', async () => {
    const m = mountPage({ composerMarker: true, permissions: ['thread.archive'] })
    await m.settle()

    expect(m.app.one('[data-testid="thread-composer"]')?.props['data-can-upload-images']).toBe('false')
    m.app.unmount()
  })

  test('AC-12: holding thread.image.upload opens the gate', async () => {
    const m = mountPage({ composerMarker: true, permissions: ['thread.archive', 'thread.image.upload'] })
    await m.settle()

    expect(m.app.one('[data-testid="thread-composer"]')?.props['data-can-upload-images']).toBe('true')
    m.app.unmount()
  })

  test('AC-12: while the permission read is pending the page fails closed', async () => {
    const m = mountPage({ composerMarker: true, permissions: ['thread.image.upload'], permissionPending: true })
    await m.settle()

    expect(m.app.one('[data-testid="thread-composer"]')?.props['data-can-upload-images']).toBe('false')
    m.app.unmount()
  })
})

/**
 * thread-steer US-007: the project page passes the turn context the composer's hint needs (a running turn, the thread's
 * backend kind, whether a message already waits) and runs a waiting message's Discard through its own controller.
 */
describe('US-007 thread-steer: pages/[project]/threads/[id].vue — composer hint context and message discard', () => {
  test('US-007 AC-3: a running turn on a native thread reaches the composer as turnRunning with its backend kind', async () => {
    const m = mountPage({
      composerMarker: true,
      thread: threadDetail({ backend: { kind: 'native' } }),
      messages: [message({ id: 'm1', seq: 1, status: 'streaming', content: 'working' })],
    })
    await m.settle()

    const composer = m.app.one('[data-testid="thread-composer"]')
    expect(composer?.props['data-turn-running']).toBe('true')
    expect(composer?.props['data-backend-kind']).toBe('native')
    expect(composer?.props['data-has-waiting-message']).toBe('false')
    m.app.unmount()
  })

  test('US-007 AC-4: an ACP thread hands its own backend kind to the composer', async () => {
    const m = mountPage({
      composerMarker: true,
      thread: threadDetail({ backend: { kind: 'acp', agent: 'codex' } }),
      messages: [message({ id: 'm1', seq: 1, status: 'streaming', content: 'working' })],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-composer"]')?.props['data-backend-kind']).toBe('acp')
    m.app.unmount()
  })

  test('US-007: a waiting message reaches the composer as has-waiting-message without a running turn', async () => {
    const m = mountPage({
      composerMarker: true,
      messages: [
        message({ id: 'm1', seq: 1, status: 'complete', content: 'done' }),
        message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', content: 'next please' }),
      ],
    })
    await m.settle()

    const composer = m.app.one('[data-testid="thread-composer"]')
    expect(composer?.props['data-has-waiting-message']).toBe('true')
    expect(composer?.props['data-turn-running']).toBe('false')
    m.app.unmount()
  })

  test('US-007 AC-8: clicking Discard on a waiting message runs the project controller action', async () => {
    const m = mountPage({
      // branch fix B5: the page resolves the viewer's send grant, so a permitted viewer is one that holds the key.
      permissions: ['thread.archive', 'thread.message.send'],
      messages: [
        message({ id: 'm1', seq: 1, status: 'complete', content: 'done' }),
        message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', authorUserId: 'u1', content: 'next please' }),
      ],
    })
    await m.settle()

    const discard = m.app.one('[data-testid="thread-message-discard"]')
    expect(discard).toBeDefined()
    if (typeof discard?.props.onClick !== 'function') throw new Error('the Discard control has no click handler')
    ;(discard.props.onClick as () => void)()
    await m.settle()

    expect(m.discardMessage).toHaveBeenCalledWith('m2')
    m.app.unmount()
  })

  /**
   * branch fix B5: the send key the discard route declares decides who is offered the control at all. A reader whose
   * keys hold no send grant, and an own-row holder looking at somebody else's message, must not see it — the API
   * refuses those clicks, but the page must not offer them.
   */
  test.each([
    ['no send grant', ['thread.archive'], 'u1'],
    ['own-row grant on another author', ['thread.message.send.own'], 'u2'],
    ['keys still loading', [], 'u1'],
  ] as const)('B5: a viewer with %s sees no Discard on a waiting message', async (_label, permissions, authorUserId) => {
    const m = mountPage({
      permissions: [...permissions],
      messages: [
        message({ id: 'm1', seq: 1, status: 'complete', content: 'done' }),
        message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', authorUserId, content: 'next please' }),
      ],
    })
    await m.settle()

    // The state itself still renders: the message waits, this viewer simply cannot take it back.
    expect(m.app.one('[data-testid="thread-message-state-label"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-message-discard"]')).toBeUndefined()
    m.app.unmount()
  })

  test('B5: an own-row holder sees Discard on their own waiting message', async () => {
    const m = mountPage({
      permissions: ['thread.archive', 'thread.message.send.own'],
      messages: [message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', authorUserId: 'u1', content: 'mine' })],
    })
    await m.settle()

    expect(m.app.one('[data-testid="thread-message-discard"]')).toBeDefined()
    m.app.unmount()
  })

  /**
   * branch fix B4: the discard route is approval-gated, so a held discard answers with the request it raised and the
   * message is still waiting. The page names that request instead of claiming the message went away, and toasts no
   * error — the same treatment the composer gives a held send.
   */
  test('B4: a held discard names the approval request and toasts no error', async () => {
    const m = mountPage({
      permissions: ['thread.archive', 'thread.message.send'],
      messages: [message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', authorUserId: 'u1', content: 'next please' })],
      discardResult: { ok: false, pendingApproval: 'req-7' },
      // The real English copy, so the assertion reads the string the person sees (with its request id).
      i18n: () => enI18n(),
    })
    await m.settle()

    const discard = m.app.one('[data-testid="thread-message-discard"]')
    if (typeof discard?.props.onClick !== 'function') throw new Error('the Discard control has no click handler')
    ;(discard.props.onClick as () => void)()
    await m.settle()

    expect(m.toasts.successes).toEqual(['Discard pending approval: req-7'])
    expect(m.toasts.errors).toEqual([])
    m.app.unmount()
  })
})

/** The composer's textarea stub (or a native textarea). */
const composerTextarea = (app: { one: (selector: string) => FakeNode | undefined }): FakeNode | undefined => app.one('[data-stub="textarea"]') ?? app.one('textarea')

/** Types `value` into the composer and presses Enter, exactly as a browser would. */
function typeAndEnter(app: { one: (selector: string) => FakeNode | undefined }, value: string): boolean {
  const field = composerTextarea(app)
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

/**
 * web-ux-p1-fixes US-003: the project thread page hands the composer its thread hold key, so a
 * pending send cannot be repeated with the unchanged draft.
 */
describe('web-ux-p1-fixes US-003: pages/[project]/threads/[id].vue — a held pending send', () => {
  test('AC-5: a pending send followed by Enter with the unchanged draft makes exactly one send call', async () => {
    const send = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: 'req-project' }))
    const m = mountPage({ permissions: ['thread.archive', 'thread.message.send'], send })
    await m.settle()

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('hello', [])

    expect(typeAndEnter(m.app, 'hello')).toBe(true)
    await m.settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(m.app.one('[data-testid="thread-send"]')?.props.disabled).toBe(true)
    m.app.unmount()
  })
})

/**
 * thread-responsive-layout US-003: the thread page is a full-width flex column that fills the height the
 * layout hands it (`fillHeight`), so the transcript is the only scroll area. Its root therefore carries no
 * centring and no max width, and the panels below the transcript keep their order inside it.
 */
describe('US-003 the project thread page fills its column', () => {
  const classesOf = (node: FakeNode | undefined): string[] =>
    node === undefined ? [] : String(node.props.class ?? '').split(/\s+/).filter(Boolean)
  const pageRoot = (app: { one: (selector: string) => FakeNode | undefined }): FakeNode => {
    const root = app.one('[data-testid="thread-page"]')
    if (root === undefined) throw new Error('the page rendered no thread-page root')
    return root
  }
  /** Every `data-testid` from `ids` the tree holds, in document order. */
  const idsInOrder = (app: { root: FakeNode }, ids: readonly string[]): string[] => {
    const seen: string[] = []
    const walk = (node: FakeNode): void => {
      const id = node.props['data-testid']
      if (typeof id === 'string' && ids.includes(id)) seen.push(id)
      node.children.forEach(walk)
    }
    walk(app.root)
    return seen
  }

  test('AC-1: the root is a full-width flex column that scrolls and is never capped or centred', async () => {
    const m = mountPage()
    try {
      await m.settle()
      const classes = classesOf(pageRoot(m.app))
      expect(classes).toEqual(expect.arrayContaining(['flex', 'flex-1', 'flex-col', 'min-h-0', 'overflow-y-auto']))
      expect(classes.filter(name => name.startsWith('max-w-'))).toEqual([])
      expect(classes).not.toContain('mx-auto')
    } finally {
      m.app.unmount()
    }
  })

  test('AC-7: the composer follows the transcript in document order, both inside the page root', async () => {
    const m = mountPage()
    try {
      await m.settle()
      const root = pageRoot(m.app)
      expect(idsInOrder(m.app, ['thread-timeline', 'thread-composer'])).toEqual(['thread-timeline', 'thread-composer'])
      expect(m.app.find('[data-testid="thread-timeline"]', root)).toHaveLength(1)
      expect(m.app.find('[data-testid="thread-composer"]', root)).toHaveLength(1)
    } finally {
      m.app.unmount()
    }
  })
})

/**
 * thread-grow-in-place US-014: the page renders the thread's worktrees through the strip, one row per worktree. A
 * PROJECT thread with no worktree yet shows no row (and so no actions); a REPO thread shows its one row; a PROJECT
 * thread's creator sees that row's Publish.
 */
describe('US-014: the worktree strip on the thread page', () => {
  test('AC-11: a PROJECT thread with worktrees [] renders no worktree row', async () => {
    const m = mountPage({ thread: threadDetail({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null, worktrees: [] }) })
    await m.settle()

    expect(m.app.find('[data-testid="thread-worktree-row"]')).toHaveLength(0)
    expect(m.app.find('[data-testid="thread-action-publish"]')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-12: a REPO thread with one worktree renders one worktree row', async () => {
    const m = mountPage({ thread: threadDetail() })
    await m.settle()

    const rows = m.app.find('[data-testid="thread-worktree-row"]')
    expect(rows).toHaveLength(1)
    expect(m.app.textOf(rows[0])).toContain('acme/app')
    expect(m.app.textOf(rows[0])).toContain('feat/add-auth')
    m.app.unmount()
  })

  test('AC-13: a PROJECT thread shows Publish in its worktree row for its creator', async () => {
    const m = mountPage({
      thread: threadDetail({
        kind: 'PROJECT',
        repoId: null,
        baseRef: null,
        feature: null,
        specPath: null,
        mode: 'ask',
        createdById: 'u1',
        worktrees: [worktree({ repoId: 'r7', repo: 'acme/app', feature: 'bundle', writtenPaths: ['spec.md'] })],
      }),
      creatorId: 'u1',
      viewerId: 'u1',
    })
    await m.settle()

    const row = m.app.one('[data-testid="thread-worktree-row"]')
    expect(row).toBeDefined()
    expect(m.app.one('[data-testid="thread-action-publish"]', row)).toBeDefined()
    m.app.unmount()
  })
})

/**
 * worktree-cleanup US-009: the archive dialog's unpublished-work warning and its 409 recovery.
 *
 * The dialog lists the thread's unpublished worktrees from the detail the page already holds, and its confirm — the
 * "Archive anyway" confirmation — sends `force: true`. When the route refuses with 409 `threads.archiveUnpublished`
 * (the detail the page held was older than the runner's last write), the page reloads the thread and opens the dialog
 * again, now naming the unpublished worktrees, so the person can confirm the force explicitly.
 */
describe('worktree-cleanup US-009: the archive dialog on the thread page', () => {
  const unpublished = (over: Record<string, unknown> = {}): ThreadWorktreeDto =>
    worktree({ repoId: 'r1', repo: 'owner/r1', unpublished: true, writtenPaths: ['src/a.ts', 'src/b.ts'], ...over })

  const clickTestId = async (m: ReturnType<typeof mountPage>, testId: string): Promise<void> => {
    if (testId === 'thread-archive') {
      const more = m.app.one('[data-testid="thread-more"]')
      if (more?.props.onClick) (more.props.onClick as () => void)()
    }
    const node = m.app.one(`[data-testid="${testId}"]`)
    expect(node).toBeDefined()
    if (node === undefined) return
    ;(node.props.onClick as () => void)()
    await m.settle()
  }

  test('the page hands the thread\'s worktrees to the controls and confirms with force false when none is unpublished', async () => {
    const m = mountPage({ realControls: true, i18n: () => enI18n() })
    await m.settle()

    await clickTestId(m, 'thread-archive')
    // The ordinary dialog: no unpublished list, the existing confirm label, and no force on the wire.
    expect(m.app.one('[data-testid="thread-archive-unpublished"]')).toBeUndefined()
    expect(m.app.text()).toContain('The thread is closed to new turns. You cannot undo this.')

    await clickTestId(m, 'thread-archive-confirm')
    expect(m.archive).toHaveBeenCalledWith(false)
    m.app.unmount()
  })

  test('the archive dialog lists the unpublished worktree and confirms with force true', async () => {
    const m = mountPage({
      thread: threadDetail({ worktrees: [unpublished()] }),
      realControls: true,
      i18n: () => enI18n(),
    })
    await m.settle()

    await clickTestId(m, 'thread-archive')
    const list = m.app.one('[data-testid="thread-archive-unpublished"]')
    expect(list).toBeDefined()
    if (list === undefined) {
      m.app.unmount()
      return
    }
    expect(m.app.textOf(list)).toContain('owner/r1')
    expect(m.app.textOf(list)).toContain('2 files not published')
    expect(m.app.text()).toContain('Archive anyway')

    await clickTestId(m, 'thread-archive-confirm')
    expect(m.archive).toHaveBeenCalledWith(true)
    m.app.unmount()
  })

  test('AC-8: a 409 archiveUnpublished refusal reloads the thread and opens the archive dialog again', async () => {
    const conflict = new ApiError(409, 'This thread has worktrees with unpublished work; archive again with force to discard them', undefined, 409)
    let refuse: (value: unknown) => void = () => undefined
    const archive = jest.fn(() => new Promise<unknown>((resolve) => { refuse = resolve }))
    const m = mountPage({ thread: threadDetail({ worktrees: [worktree()] }), realControls: true, i18n: () => enI18n(), archive })
    await m.settle()

    await clickTestId(m, 'thread-archive')
    await clickTestId(m, 'thread-archive-confirm')
    // The confirmation closed the dialog while the request was in flight.
    expect(m.app.one('[data-testid="thread-archive-confirm"]')).toBeUndefined()

    // The runner had reported unpublished work since this page read the thread: the route refuses.
    m.thread.value = threadDetail({ worktrees: [unpublished()] })
    refuse({ ok: false, error: conflict })
    await m.settle()

    expect(m.reloadThread).toHaveBeenCalledTimes(1)
    expect(m.toasts.errors).toEqual([])
    const reopened = m.app.one('[data-testid="thread-archive-unpublished"]')
    expect(reopened).toBeDefined()
    expect(reopened === undefined ? '' : m.app.textOf(reopened)).toContain('2 files not published')
    expect(m.app.text()).toContain('Archive anyway')

    // The reopened dialog's confirmation is the force one.
    await clickTestId(m, 'thread-archive-confirm')
    expect(m.archive).toHaveBeenLastCalledWith(true)
    m.app.unmount()
  })

  test('an archive refusal that is not a 409 toasts the API message and reloads nothing', async () => {
    const error = new ApiError(500, 'archive exploded')
    const m = mountPage({ realControls: true, i18n: () => enI18n(), archive: jest.fn(async () => ({ ok: false, error })) })
    await m.settle()

    await clickTestId(m, 'thread-archive')
    await clickTestId(m, 'thread-archive-confirm')

    expect(m.reloadThread).not.toHaveBeenCalled()
    expect(m.toasts.errors).toEqual([extractApiError(error)])
    m.app.unmount()
  })
})

/**
 * US-013: the auto-approve card lives in the spec panel's Flow pane when the thread has a spec, and the page
 * answers the approval bar's `started` and the strip's `start-again` / `open-flow-tab` events.
 */
describe('US-013: project thread page — the Flow tab, start and start again', () => {
  const withSpec = () => threadDetail({ worktrees: [worktree({ repoId: 'r1', latestSpecVersion: 1, latestSpecSha256: 'a'.repeat(64) })] })
  const stoppedStatus = { flowId: 'f1', repoId: 'r1', feature: 'add-auth', kind: 'stopped', stages: [], nextStage: null, currentStep: 'RUN', currentJobId: null, stepStartedAt: null, spentUsd: '0', costCapUsd: '1', stopReason: null, stopDetail: null, prNumber: null, questionCount: 0, liveCount: 1, endedAt: null, retryJobId: null, retryBlocked: null }

  const inside = (node: FakeNode | undefined, ancestor: FakeNode | undefined): boolean => {
    if (node === undefined || ancestor === undefined) return false
    let current = node.parent
    while (current !== null) {
      if (current === ancestor) return true
      current = current.parent
    }
    return false
  }

  const clickTestId = async (m: ReturnType<typeof mountPage>, testId: string): Promise<void> => {
    const node = m.app.one(`[data-testid="${testId}"]`)
    expect(node).toBeDefined()
    if (node === undefined) return
    ;(node.props.onClick as () => void)()
    await m.settle()
  }

  const panelOf = (m: ReturnType<typeof mountPage>) => m.app.one('[data-testid="thread-spec-panel-marker"]')
  const pageFocusTarget = (expectedId: string) => {
    const scrollIntoView = jest.fn()
    const focus = jest.fn()
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const getElementById = jest.fn((id: string) => (id === expectedId ? ({ scrollIntoView, focus } as unknown as HTMLElement) : null))
    ;(globalThis as { document?: Document }).document = { getElementById } as unknown as Document
    return {
      scrollIntoView,
      focus,
      getElementById,
      restore: () => {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, 'document')
        else Object.defineProperty(globalThis, 'document', descriptor)
      },
    }
  }

  /** Replaces `window` with a narrow one (below the `lg` breakpoint), as the #702 responsive tests do. */
  const withNarrowWindow = async (body: () => Promise<void>): Promise<void> => {
    const host = globalThis as { window?: unknown }
    const original = host.window
    host.window = {
      ...(typeof original === 'object' && original !== null ? original : {}),
      matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
    }
    try {
      await body()
    } finally {
      host.window = original
    }
  }

  test('AC-4: with a spec panel the auto-approve card renders inside the panel\'s flow slot', async () => {
    const m = mountPage({ thread: withSpec() })
    await m.settle()
    const card = m.app.one('[data-testid="thread-preapproval-card"]')
    const slot = m.app.one('[data-testid="spec-flow-slot"]')
    expect(panelOf(m)).toBeDefined()
    expect(card).toBeDefined()
    expect(inside(card, slot)).toBe(true)
    // The card is mounted once: it is not also left in the page column.
    expect(m.app.find('[data-testid="thread-preapproval-card"]')).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-5: without worktrees the auto-approve card renders in the page column', async () => {
    const m = mountPage({ thread: threadDetail({ kind: 'PROJECT', worktrees: [] }) })
    await m.settle()
    const card = m.app.one('[data-testid="thread-preapproval-card"]')
    expect(card).toBeDefined()
    expect(panelOf(m)).toBeUndefined()
    expect(inside(card, panelOf(m))).toBe(false)
    expect(m.app.one('[data-testid="spec-flow-slot"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-10: when the approval bar reports a start the page selects the Flow tab', async () => {
    const m = mountPage({ thread: withSpec() })
    await m.settle()
    expect(panelOf(m)?.props['data-tab']).toBe('spec')

    await clickTestId(m, 'spec-approval-bar')

    expect(panelOf(m)?.props['data-tab']).toBe('flow')
    m.app.unmount()
  })

  test('AC-11: when the approval bar reports a start the timeline is followed once', async () => {
    const m = mountPage({ thread: withSpec(), followProbe: true })
    await m.settle()
    expect(m.follow).not.toHaveBeenCalled()

    await clickTestId(m, 'spec-approval-bar')

    expect(m.follow).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('US-013: a start also refreshes the page\'s shared flow status', async () => {
    const m = mountPage({ thread: withSpec() })
    await m.settle()
    await clickTestId(m, 'spec-approval-bar')
    expect(m.refreshFlowStatus).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('US-013: the page hands its flow status to the approval bars', async () => {
    const m = mountPage({ thread: withSpec(), flowStatus: { kind: 'running' } })
    await m.settle()
    expect(m.app.one('[data-testid="spec-approval-bar"]')?.props['data-flow-kind']).toBe('running')
    m.app.unmount()
  })

  test('AC-12: on a wide screen with the panel collapsed, start-again expands the panel', async () => {
    const m = mountPage({ thread: withSpec(), flowStatus: stoppedStatus, panelCollapsed: true })
    await m.settle()
    expect(panelOf(m)?.props['data-collapsed']).toBe('true')

    await clickTestId(m, 'strip-start-again')

    expect(panelOf(m)?.props['data-collapsed']).toBe('false')
    m.app.unmount()
  })

  test('AC-13: on a wide screen, start-again calls focusStart after the Flow tab is selected', async () => {
    const m = mountPage({ thread: withSpec(), flowStatus: stoppedStatus })
    await m.settle()
    expect(panelOf(m)?.props['data-tab']).toBe('spec')

    await clickTestId(m, 'strip-start-again')

    expect(m.focusStartCalls).toEqual([{ tab: 'flow' }])
    m.app.unmount()
  })

  test('AC-14: on a narrow screen, start-again opens the spec sheet on the Flow tab', async () => {
    await withNarrowWindow(async () => {
      const m = mountPage({ thread: withSpec(), flowStatus: stoppedStatus })
      await m.settle()
      expect(m.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()

      await clickTestId(m, 'strip-start-again')

      const sheet = m.app.one('[data-testid="thread-spec-sheet"]')
      expect(sheet).toBeDefined()
      expect(m.app.find('[data-testid="thread-spec-panel-marker"]', sheet)).toHaveLength(1)
      expect(panelOf(m)?.props['data-tab']).toBe('flow')
      m.app.unmount()
    })
  })

  test('AC-17: when focusStart finds no start control the panel stays expanded on the Flow tab', async () => {
    const m = mountPage({ thread: withSpec(), flowStatus: stoppedStatus, panelCollapsed: true, focusStartResult: false })
    await m.settle()

    await clickTestId(m, 'strip-start-again')

    expect(m.focusStartCalls).toHaveLength(1)
    expect(panelOf(m)?.props['data-collapsed']).toBe('false')
    expect(panelOf(m)?.props['data-tab']).toBe('flow')
    m.app.unmount()
  })

  test('B4: without a spec panel, start-again focuses the page-column start control, not a hidden tab', async () => {
    const target = pageFocusTarget('thread-start-flow')
    const m = mountPage({ thread: threadDetail(), flowStatus: stoppedStatus })
    try {
      await m.settle()
      expect(panelOf(m)).toBeUndefined()
      await clickTestId(m, 'strip-start-again')
      expect(target.getElementById.mock.calls).toEqual([['thread-start-flow']])
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
      expect(target.focus).toHaveBeenCalledWith({ preventScroll: true })
      expect(m.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()
      expect(m.focusStartCalls).toEqual([])
    } finally { m.app.unmount(); target.restore() }
  })

  test('B4: without a spec panel and start control, start-again falls back to the page-column flow list', async () => {
    const target = pageFocusTarget('thread-flows-panel')
    const m = mountPage({ thread: threadDetail({ kind: 'PROJECT', worktrees: [] }), flowStatus: stoppedStatus })
    try {
      await m.settle()
      await clickTestId(m, 'strip-start-again')
      expect(target.getElementById.mock.calls).toEqual([['thread-start-flow'], ['thread-flows-panel']])
      expect(target.focus).toHaveBeenCalledWith({ preventScroll: true })
      expect(m.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()
    } finally { m.app.unmount(); target.restore() }
  })

  test('B4: without a spec panel, open-flow-tab focuses the page-column flow list', async () => {
    const target = pageFocusTarget('thread-flows-panel')
    const m = mountPage({
      thread: threadDetail(), flowStatus: { ...stoppedStatus, kind: 'running', liveCount: 2 },
    })
    try {
      await m.settle()
      await clickTestId(m, 'strip-open-flow-tab')
      expect(target.getElementById.mock.calls).toEqual([['thread-flows-panel']])
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
      expect(target.focus).toHaveBeenCalledWith({ preventScroll: true })
      expect(panelOf(m)).toBeUndefined()
      expect(m.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()
    } finally { m.app.unmount(); target.restore() }
  })

  test('B4: on a narrow screen no-spec actions never open a non-existent sheet', async () => {
    await withNarrowWindow(async () => {
      const startTarget = pageFocusTarget('thread-start-flow')
      const stopped = mountPage({ thread: threadDetail(), flowStatus: stoppedStatus })
      try {
        await stopped.settle()
        await clickTestId(stopped, 'strip-start-again')
        expect(startTarget.focus).toHaveBeenCalledWith({ preventScroll: true })
        expect(stopped.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()
      } finally { stopped.app.unmount(); startTarget.restore() }

      const flowTarget = pageFocusTarget('thread-flows-panel')
      const live = mountPage({ thread: threadDetail(), flowStatus: { ...stoppedStatus, kind: 'running', liveCount: 2 } })
      try {
        await live.settle()
        await clickTestId(live, 'strip-open-flow-tab')
        expect(flowTarget.focus).toHaveBeenCalledWith({ preventScroll: true })
        expect(live.app.one('[data-testid="thread-spec-sheet"]')).toBeUndefined()
      } finally { live.app.unmount(); flowTarget.restore() }
    })
  })

  test('B5: open-flow-tab asks the spec panel for the thread-wide flow list, and start-again restores worktree scope', async () => {
    const m = mountPage({
      thread: withSpec(), flowStatus: { ...stoppedStatus, kind: 'running', liveCount: 2 },
    })
    await m.settle()
    expect(panelOf(m)?.props['data-flow-all-repos']).toBe('false')

    await clickTestId(m, 'strip-open-flow-tab')
    expect(panelOf(m)?.props['data-flow-all-repos']).toBe('true')
    expect(panelOf(m)?.props['data-tab']).toBe('flow')

    await clickTestId(m, 'strip-start-again')
    expect(panelOf(m)?.props['data-flow-all-repos']).toBe('false')
    m.app.unmount()
  })

  test('US-015 AC-11/12: todo panel is pinned inside an open wide spec panel, not above the composer', async () => {
    const host = globalThis as { window?: unknown }
    const original = host.window
    host.window = {
      ...(typeof original === 'object' && original !== null ? original : {}),
      matchMedia: () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }),
    }
    const thread = threadDetail({
      todos: { source: 'tool', updatedAt: '', items: [{ text: 'todo', status: 'pending' }] },
      worktrees: [worktree({ latestSpecVersion: 1, latestSpecSha256: 'a'.repeat(64) })],
    })
    const m = mountPage({ thread, specPanelMarker: true })
    try {
      await m.settle()
      const pinned = m.app.one('[data-testid="spec-pinned-slot"]')
      expect(pinned).toBeDefined()
      expect(m.app.one('[data-testid="thread-todo-panel"]', pinned)).toBeDefined()
      expect(m.app.find('[data-testid="thread-todo-panel"]')).toHaveLength(1)
      expect(m.app.one('[data-testid="thread-needs-you"]')).toBeUndefined()
    } finally {
      m.app.unmount()
      host.window = original
    }
  })

  test('US-015 AC-15: on a wide screen with the panel collapsed, open-flow-tab expands it on the Flow tab', async () => {
    const m = mountPage({ thread: withSpec(), flowStatus: stoppedStatus, panelCollapsed: true })
    await m.settle()

    await clickTestId(m, 'strip-open-flow-tab')

    expect(panelOf(m)?.props['data-collapsed']).toBe('false')
    expect(panelOf(m)?.props['data-tab']).toBe('flow')
    expect(m.focusStartCalls).toEqual([])
    m.app.unmount()
  })

  test('US-013: on a narrow screen, open-flow-tab opens the spec sheet on the Flow tab', async () => {
    await withNarrowWindow(async () => {
      const m = mountPage({ thread: withSpec(), flowStatus: stoppedStatus })
      await m.settle()
      await clickTestId(m, 'strip-open-flow-tab')
      expect(m.app.one('[data-testid="thread-spec-sheet"]')).toBeDefined()
      expect(panelOf(m)?.props['data-tab']).toBe('flow')
      expect(m.focusStartCalls).toEqual([])
      m.app.unmount()
    })
  })

  const attentionThread = (over: Record<string, unknown> = {}): ThreadDetailDto => threadDetail({
    worktrees: [worktree({ latestSpecVersion: 1, latestSpecSha256: 'a'.repeat(64) })],
    pendingQuestion: { requestId: 'q-1', text: 'Need an answer?', expiresAt: '2030-01-01T00:00:00.000Z' },
    activeJob: { id: 'j1', state: 'RUNNING', requesterUserId: 'u1' },
    ...over,
  })
  const withViewport = async (matches: boolean, run: () => Promise<void>): Promise<void> => {
    const host = globalThis as { window?: unknown }
    const original = host.window
    host.window = {
      ...(typeof original === 'object' && original !== null ? original : {}),
      matchMedia: () => ({ matches, addEventListener: () => undefined, removeEventListener: () => undefined }),
    }
    try { await run() } finally { host.window = original }
  }
  const insideNode = (node: FakeNode | undefined, ancestor: FakeNode | undefined): boolean => {
    let parent = node?.parent ?? null
    while (parent !== null) {
      if (parent === ancestor) return true
      parent = parent.parent
    }
    return false
  }
  const beforeNode = (first: FakeNode | undefined, second: FakeNode | undefined): boolean =>
    first?.parent !== undefined && first.parent === second?.parent
      && first.parent.children.indexOf(first) < first.parent.children.indexOf(second as FakeNode)
  const focusTarget = (expectedId = 'needs-you-first') => {
    const scrollIntoView = jest.fn()
    const focus = jest.fn()
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const getElementById = jest.fn((id: string) => (id === expectedId ? ({ scrollIntoView, focus } as unknown as HTMLElement) : null))
    ;(globalThis as { document?: Document }).document = { getElementById } as unknown as Document
    return {
      scrollIntoView,
      focus,
      getElementById,
      restore: () => {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, 'document')
        else Object.defineProperty(globalThis, 'document', descriptor)
      },
    }
  }

  test('US-015 AC-1/2: open wide panel owns the only Needs you placement', async () => {
    await withViewport(true, async () => {
      const m = mountPage({ thread: attentionThread({ todos: { source: 'tool', updatedAt: '', items: [] } }) })
      try {
        await m.settle()
        const needs = m.app.one('[data-testid="thread-needs-you"]')
        const pinned = m.app.one('[data-testid="spec-pinned-slot"]')
        expect(needs).toBeDefined()
        expect(insideNode(needs, pinned)).toBe(true)
        expect(m.app.find('[data-testid="thread-needs-you"]')).toHaveLength(1)
        expect(beforeNode(needs, m.app.one('[data-testid="thread-composer"]'))).toBe(false)
      } finally { m.app.unmount() }
    })
  })

  test('US-015 AC-3: collapsed panel uses one Needs you item above the composer', async () => {
    await withViewport(true, async () => {
      const m = mountPage({ thread: attentionThread(), panelCollapsed: true })
      try {
        await m.settle()
        const needs = m.app.one('[data-testid="thread-needs-you"]')
        expect(needs).toBeDefined()
        expect(insideNode(needs, m.app.one('[data-testid="spec-pinned-slot"]'))).toBe(false)
        expect(beforeNode(needs, m.app.one('[data-testid="thread-composer"]'))).toBe(true)
        expect(m.app.textOf(needs as FakeNode)).toContain('1 of 1')
      } finally { m.app.unmount() }
    })
  })

  test('US-015 AC-4: a thread without worktrees keeps one-mode Needs you above the composer', async () => {
    const m = mountPage({ thread: attentionThread({ kind: 'PROJECT', worktrees: [] }) })
    try {
      await m.settle()
      const needs = m.app.one('[data-testid="thread-needs-you"]')
      expect(needs).toBeDefined()
      expect(m.app.one('[data-testid="thread-spec-panel-marker"]')).toBeUndefined()
      expect(m.app.textOf(needs as FakeNode)).toContain('1 of 1')
      expect(beforeNode(needs, m.app.one('[data-testid="thread-composer"]'))).toBe(true)
    } finally { m.app.unmount() }
  })

  test('B3: a typed answer survives collapsing the spec panel', async () => {
    await withViewport(true, async () => {
      const m = mountPage({ thread: attentionThread(), permissions: ['thread.answer'] })
      try {
        await m.settle()
        const panelInput = m.app.one('[data-testid="thread-answer-input"]')
        expect(panelInput).toBeDefined()
        ;(panelInput?.props['onUpdate:modelValue'] as ((value: string) => void) | undefined)?.('keep this answer')
        await m.settle()

        m.panelCollapsed.value = true
        await m.settle()

        const pageInput = m.app.one('[data-testid="thread-answer-input"]')
        expect(pageInput).toBeDefined()
        expect(pageInput?.props['model-value']).toBe('keep this answer')
        const needs = m.app.one('[data-testid="thread-needs-you"]')
        expect(m.app.textOf(needs as FakeNode)).toContain('1 of 1')
      } finally { m.app.unmount() }
    })
  })

  test('B3: a typed answer survives resizing the panel open and closed', async () => {
    const host = globalThis as { window?: unknown }
    const original = host.window
    const listeners: Array<(event: { matches: boolean }) => void> = []
    host.window = {
      ...(typeof original === 'object' && original !== null ? original : {}),
      matchMedia: () => ({
        matches: true,
        addEventListener: (_: string, fn: (event: { matches: boolean }) => void) => { listeners.push(fn) },
        removeEventListener: () => undefined,
      }),
    }
    const m = mountPage({ thread: attentionThread(), permissions: ['thread.answer'] })
    try {
      await m.settle()
      const panelInput = m.app.one('[data-testid="thread-answer-input"]')
      ;(panelInput?.props['onUpdate:modelValue'] as ((value: string) => void) | undefined)?.('resize draft')
      await m.settle()

      listeners.forEach((fn) => fn({ matches: false }))
      await m.settle()
      expect(m.app.one('[data-testid="thread-answer-input"]')?.props['model-value']).toBe('resize draft')

      listeners.forEach((fn) => fn({ matches: true }))
      await m.settle()
      expect(m.app.one('[data-testid="thread-answer-input"]')?.props['model-value']).toBe('resize draft')
    } finally {
      m.app.unmount()
      host.window = original
    }
  })

  test('B3: collapsing the panel during Approve all lets the batch finish', async () => {
    await withViewport(true, async () => {
      let releaseFirst: (value: unknown) => void = () => undefined
      const apiPost = jest.fn((path: string) => {
        if (path.endsWith('/approvals/a1')) return new Promise((resolve) => { releaseFirst = resolve })
        return Promise.resolve({})
      })
      const m = mountPage({
        apiPost,
        thread: attentionThread({ pendingApprovals: [approval({ requestId: 'a1' }), approval({ requestId: 'a2' })] }),
        permissions: MODE_KEYS,
      })
      try {
        await m.settle()
        const all = m.app.one('[data-testid="review-all"]')
        expect(all).toBeDefined()
        ;(all?.props.onClick as (() => void) | undefined)?.()
        await m.settle()
        const confirm = m.app.one('[data-testid="review-confirm"]')
        expect(confirm).toBeDefined()
        const batch = (confirm?.props.onClick as (() => Promise<void>) | undefined)?.()
        await new Promise((resolve) => { setImmediate(resolve) })
        expect(apiPost).toHaveBeenCalledTimes(1)

        m.panelCollapsed.value = true
        await m.settle()
        releaseFirst({})
        await batch
        await m.settle()

        expect(apiPost.mock.calls.map(([path]) => String(path))).toEqual([
          '/projects/web/threads/th1/approvals/a1',
          '/projects/web/threads/th1/approvals/a2',
        ])
      } finally { m.app.unmount() }
    })
  })

  test('B3: a queued approval survives collapsing the panel and paging back to it', async () => {
    await withViewport(true, async () => {
      const m = mountPage({
        thread: attentionThread({ pendingApprovals: [approval({ requestId: 'a1' })] }),
        permissions: MODE_KEYS,
      })
      try {
        await m.settle()
        const approve = m.app.one('[data-testid="thread-approval-approve"]')
        expect(approve).toBeDefined()
        ;(approve?.props.onClick as (() => void) | undefined)?.()
        await m.settle()
        expect(m.app.one('[data-testid="thread-approval-queued"]')).toBeDefined()

        // Collapsing moves Needs you from the panel section into the one-item page pager, where the question is
        // first and the review unmounts; paging next mounts a fresh review over the same page-owned state.
        m.panelCollapsed.value = true
        await m.settle()
        expect(m.app.one('[data-testid="thread-approval-queued"]')).toBeUndefined()
        const next = m.app.one('[data-testid="needs-you-next"]')
        expect(next).toBeDefined()
        ;(next?.props.onClick as (() => void) | undefined)?.()
        await m.settle()

        const queued = m.app.one('[data-testid="thread-approval-queued"]')
        expect(queued).toBeDefined()
        expect(m.app.textOf(queued as FakeNode)).toBe('Decision sent. Waiting for the session to apply it.')
        expect(m.app.one('[data-testid="thread-approval-approve"]')?.props.disabled).toBe(true)
        expect(m.app.one('[data-testid="thread-approval-deny"]')?.props.disabled).toBe(true)
        expect(m.app.one('[data-testid="review-all"]')).toBeUndefined()
      } finally { m.app.unmount() }
    })
  })

  test('B3: a held policy request survives collapsing the panel and paging back to it', async () => {
    await withViewport(true, async () => {
      const m = mountPage({
        thread: attentionThread({ pendingApprovals: [approval({ requestId: 'a1' })] }),
        permissions: MODE_KEYS,
        answerResult: { ok: false, pendingApproval: 'held-1' },
      })
      try {
        await m.settle()
        const approve = m.app.one('[data-testid="thread-approval-approve"]')
        expect(approve).toBeDefined()
        ;(approve?.props.onClick as (() => void) | undefined)?.()
        await m.settle()
        expect(m.app.one('[data-testid="thread-approval-policy-pending"]')).toBeDefined()

        m.panelCollapsed.value = true
        await m.settle()
        expect(m.app.one('[data-testid="thread-approval-policy-pending"]')).toBeUndefined()
        const next = m.app.one('[data-testid="needs-you-next"]')
        expect(next).toBeDefined()
        ;(next?.props.onClick as (() => void) | undefined)?.()
        await m.settle()

        const pending = m.app.one('[data-testid="thread-approval-policy-pending"]')
        expect(pending).toBeDefined()
        expect(m.app.textOf(pending as FakeNode)).toContain('held-1')
        expect(m.app.one('[data-testid="thread-approval-approve"]')?.props.disabled).toBe(true)
        expect(m.app.one('[data-testid="thread-approval-deny"]')?.props.disabled).toBe(true)
        expect(m.app.one('[data-testid="review-all"]')).toBeUndefined()
      } finally { m.app.unmount() }
    })
  })

  test.each(['new', 'unchanged'])('B3: a held retry executes while paged away (runner rejection: %s)', async (outcome) => {
    await withViewport(true, async () => {
      const delivery = { decision: 'allow', result: 'rejected', detail: 'session_closed', at: '2026-10-14T10:00:00Z' }
      const policyStatus = jest.fn(async () => ({ status: 'pending' }))
      const m = mountPage({
        thread: attentionThread({ pendingApprovals: [approval({ delivery })] }),
        permissions: MODE_KEYS,
        answerResult: { ok: false, pendingApproval: 'held-1' },
        policyStatus,
      })
      try {
        await m.settle()
        await clickTestId(m, 'thread-approval-approve')
        expect(m.app.one('[data-testid="thread-approval-policy-pending"]')).toBeDefined()
        m.panelCollapsed.value = true
        await m.settle()
        expect(m.app.one('[data-testid="thread-approval"]')).toBeUndefined()

        policyStatus.mockResolvedValue({ status: 'executed' })
        const at = outcome === 'new' ? '2026-10-14T10:01:00Z' : delivery.at
        m.thread.value = attentionThread({ pendingApprovals: [approval({ delivery: { ...delivery, at } })] })
        await m.settle()
        await clickTestId(m, 'needs-you-next')

        expect(m.app.one('[data-testid="thread-approval-policy-pending"]')).toBeUndefined()
        if (outcome === 'new') {
          expect(m.app.one('[data-testid="thread-approval-queued"]')).toBeUndefined()
          expect(m.app.one('[data-testid="thread-approval-rejected"]')).toBeDefined()
          expect(m.app.one('[data-testid="thread-approval-approve"]')?.props.disabled).toBe(false)
          expect(m.app.one('[data-testid="thread-approval-deny"]')?.props.disabled).toBe(false)
          // The page already saw the acknowledgement; remounting needs no second policy lookup.
          expect(policyStatus).toHaveBeenCalledTimes(1)
        } else {
          expect(m.app.one('[data-testid="thread-approval-queued"]')).toBeDefined()
          expect(m.app.one('[data-testid="thread-approval-rejected"]')).toBeUndefined()
        }
        expect(m.decideApproval).toHaveBeenCalledTimes(1)
      } finally { m.app.unmount() }
    })
  })

  test('B13: a request replaced while the first approval is in flight stops the batch', async () => {
    await withViewport(true, async () => {
      let releaseFirst: (value: unknown) => void = () => undefined
      const apiPost = jest.fn((path: string) => {
        if (path.endsWith('/approvals/a1')) return new Promise((resolve) => { releaseFirst = resolve })
        return Promise.resolve({})
      })
      const m = mountPage({
        apiPost,
        thread: attentionThread({ pendingApprovals: [approval({ requestId: 'a1' }), approval({ requestId: 'a2' })] }),
        permissions: MODE_KEYS,
      })
      try {
        await m.settle()
        ;(m.app.one('[data-testid="review-all"]')?.props.onClick as (() => void) | undefined)?.()
        await m.settle()
        const confirm = m.app.one('[data-testid="review-confirm"]')
        expect(confirm).toBeDefined()
        const batch = (confirm?.props.onClick as (() => Promise<void>) | undefined)?.()
        await new Promise((resolve) => { setImmediate(resolve) })
        expect(apiPost).toHaveBeenCalledTimes(1)

        // The pinned review unmounts on collapse, and the next request is replaced while the first is in flight.
        m.panelCollapsed.value = true
        await m.settle()
        const current = m.thread.value
        if (current !== null) {
          m.thread.value = {
            ...current,
            pendingApprovals: [approval({ requestId: 'a1' }), approval({ requestId: 'a2', summary: 'Changed request' })],
          }
        }
        await m.settle()

        releaseFirst({})
        await batch
        await m.settle()

        expect(apiPost.mock.calls.map(([path]) => String(path))).toEqual([
          '/projects/web/threads/th1/approvals/a1',
        ])
      } finally { m.app.unmount() }
    })
  })

  test('B13: leaving the page during the first approval cancels the rest of the batch', async () => {
    let releaseFirst: (value: unknown) => void = () => undefined
    const apiPost = jest.fn((path: string) => {
      if (path.endsWith('/approvals/a1')) return new Promise((resolve) => { releaseFirst = resolve })
      return Promise.resolve({})
    })
    const m = mountPage({
      apiPost,
      thread: attentionThread({ pendingApprovals: [approval({ requestId: 'a1' }), approval({ requestId: 'a2' })] }),
      permissions: MODE_KEYS,
    })
    await m.settle()
    ;(m.app.one('[data-testid="review-all"]')?.props.onClick as (() => void) | undefined)?.()
    await m.settle()
    const confirm = m.app.one('[data-testid="review-confirm"]')
    expect(confirm).toBeDefined()
    const batch = (confirm?.props.onClick as (() => Promise<void>) | undefined)?.()
    await new Promise((resolve) => { setImmediate(resolve) })
    expect(apiPost).toHaveBeenCalledTimes(1)

    // Navigating away disposes the page-owned coordinator: the in-flight request settles, the next one never sends.
    m.app.unmount()
    releaseFirst({})
    await batch
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(apiPost.mock.calls.map(([path]) => String(path))).toEqual([
      '/projects/web/threads/th1/approvals/a1',
    ])
  })

  test('US-015 AC-5: timeline gets questionElsewhere=true', async () => {
    const m = mountPage({ thread: attentionThread(), timelineMarker: true })
    try {
      await m.settle()
      expect(m.app.one('[data-testid="page-timeline-question-elsewhere"]')?.props['data-question-elsewhere']).toBe('true')
    } finally { m.app.unmount() }
  })

  test('US-015 AC-6: answering the Needs you question forwards its request id and exact text', async () => {
    const m = mountPage({ thread: attentionThread(), permissions: ['thread.answer'] })
    try {
      await m.settle()
      const input = m.app.one('[data-testid="thread-answer-input"]')
      expect(input).toBeDefined()
      ;(input?.props['onUpdate:modelValue'] as ((value: string) => void) | undefined)?.('Answer from Needs you')
      const send = m.app.one('[data-testid="thread-answer-send"]')
      expect(send).toBeDefined()
      ;(send?.props.onClick as (() => void) | undefined)?.()
      await m.settle()
      expect(m.answer).toHaveBeenCalledWith('q-1', 'Answer from Needs you')
    } finally { m.app.unmount() }
  })

  test('US-015 AC-7: header jump counts a pending question and one action as two items', async () => {
    const m = mountPage({ thread: attentionThread({ pendingActions: [{ id: 'a1', approvalId: null, tool: 'edit', preview: '', projectSlug: 'web', expiresAt: '', createdAt: '' }] }), i18n: () => enI18n() })
    try {
      await m.settle()
      expect(m.app.textOf(m.app.one('[data-testid="thread-review-jump"]') as FakeNode)).toContain('Review requests (2)')
    } finally { m.app.unmount() }
  })

  test('US-015 AC-8: header jump focuses needs-you-first', async () => {
    const target = focusTarget()
    const m = mountPage({ thread: attentionThread() })
    try {
      await m.settle()
      ;(m.app.one('[data-testid="thread-review-jump"]')?.props.onClick as (() => void) | undefined)?.()
      expect(target.getElementById.mock.calls).toEqual([['needs-you-first']])
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
      expect(target.focus).toHaveBeenCalledWith({ preventScroll: true })
    } finally { m.app.unmount(); target.restore() }
  })

  test('US-015 AC-9: strip needs-you event focuses needs-you-first', async () => {
    const target = focusTarget()
    const m = mountPage({ thread: attentionThread(), flowStatus: { kind: 'needs', flowId: 'f1', questionCount: 1 } })
    try {
      await m.settle()
      ;(m.app.one('[data-testid="strip-needs-you"]')?.props.onClick as (() => void) | undefined)?.()
      expect(target.getElementById.mock.calls).toEqual([['needs-you-first']])
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
      expect(target.focus).toHaveBeenCalledWith({ preventScroll: true })
    } finally { m.app.unmount(); target.restore() }
  })

  test('US-015 AC-10/13: collapsed rail reflects three Needs you items and 2/3 todos', async () => {
    await withViewport(true, async () => {
      const m = mountPage({
        thread: attentionThread({ pendingActions: [{ id: 'a1', approvalId: null, tool: 'edit', preview: '', projectSlug: 'web', expiresAt: '', createdAt: '' }], todos: { source: 'tool', updatedAt: '', items: [{ text: 'one', status: 'completed' }, { text: 'two', status: 'completed' }, { text: 'three', status: 'pending' }] } }),
        flowStatus: { kind: 'needs', flowId: 'f1', questionCount: 2 }, panelCollapsed: true,
      })
      try {
        await m.settle()
        const panel = m.app.one('[data-testid="thread-spec-panel-marker"]')
        expect(panel?.props['data-rail-needs-you']).toBe('3')
        expect(panel?.props['data-rail-todo-done']).toBe('2')
        expect(panel?.props['data-rail-todo-total']).toBe('3')
      } finally { m.app.unmount() }
    })
  })

  test('US-015 AC-14: narrow viewport keeps Todo above composer and out of pinned slot', async () => {
    await withViewport(false, async () => {
      const m = mountPage({ thread: attentionThread({ todos: { source: 'tool', updatedAt: '', items: [{ text: 'todo', status: 'pending' }] } }) })
      try {
        await m.settle()
        const todo = m.app.one('[data-testid="thread-todo-panel"]')
        expect(todo).toBeDefined()
        expect(beforeNode(todo, m.app.one('[data-testid="thread-composer"]'))).toBe(true)
        expect(m.app.one('[data-testid="thread-spec-panel-marker"]')).toBeUndefined()
      } finally { m.app.unmount() }
    })
  })

  test('US-015 AC-15: no pending work and null flow status hides the header jump', async () => {
    const m = mountPage({ thread: threadDetail(), flowStatus: null })
    try {
      await m.settle()
      expect(m.app.one('[data-testid="thread-review-jump"]')).toBeUndefined()
    } finally { m.app.unmount() }
  })
})

describe('mocks in the thread page', () => {
  const published = message({ toolSummary: [{ callId: 'call-1', name: 'koda_publish_mock', isError: false }] })
  const withEventSource = async (run: () => Promise<void>): Promise<void> => {
    const g = globalThis as { EventSource?: unknown }
    g.EventSource = class {}
    try {
      await run()
    } finally {
      delete g.EventSource
      mockStreams.length = 0
    }
  }

  test('loads the thread mocks and shows the card in the transcript', async () => {
    const mocksGet = jest.fn(async () => [mockDto()])
    const page = mountPage({ messages: [published], mocksGet })
    await page.settle()
    expect(mocksGet).toHaveBeenCalledWith('/projects/web/threads/th1/mocks')
    expect(page.app.one('[data-testid="thread-mock-card"]')?.props.to).toBe('/web/mocks/mk1?v=1')
    page.app.unmount()
  })

  test('reloads the list on a thread live event', async () => {
    await withEventSource(async () => {
      let list: unknown[] = []
      const mocksGet = jest.fn(async () => list)
      const page = mountPage({ messages: [published], mocksGet })
      await page.settle()
      expect(page.app.one('[data-testid="thread-mock-card"]')).toBeUndefined()
      list = [mockDto()]
      mockStreams[0]?.onThread()
      await page.settle()
      expect(mocksGet).toHaveBeenCalledTimes(2)
      expect(page.app.one('[data-testid="thread-mock-card"]')).toBeDefined()
      page.app.unmount()
    })
  })

  test('shows no mocks and no error when the read is refused', async () => {
    const mocksGet = jest.fn(async () => { throw new ApiError(40003, 'Forbidden', undefined, 403) })
    const page = mountPage({ messages: [published], mocksGet })
    await page.settle()
    expect(page.app.one('[data-testid="thread-mock-card"]')).toBeUndefined()
    expect(page.app.one('[data-testid="thread-load-error"]')).toBeUndefined()
    expect(page.toasts.errors).toEqual([])
    page.app.unmount()
  })

  test('offers the panel and its phone opener for a thread with mocks and no spec', async () => {
    const page = mountPage({
      thread: threadDetail({ kind: 'PROJECT', worktrees: [] }),
      mocksGet: jest.fn(async () => [mockDto()]),
      specPanelMarker: true,
    })
    await page.settle()
    expect(page.app.one('[data-testid="thread-spec-panel-marker"]')).toBeDefined()
    expect(page.app.one('[data-testid="thread-spec-open"]')).toBeDefined()
    page.app.unmount()
  })

  test('start again on a thread with only mocks still reaches the start-flow control', async () => {
    const focused: string[] = []
    const g = globalThis as { document?: unknown }
    g.document = { getElementById: (id: string) => ({ focus: () => { focused.push(id) } }) }
    try {
      const page = mountPage({
        thread: threadDetail({ kind: 'PROJECT', worktrees: [] }),
        mocksGet: jest.fn(async () => [mockDto()]),
        flowStatus: { kind: 'stopped' },
        specPanelMarker: true,
      })
      await page.settle()
      const button = page.app.one('[data-testid="strip-start-again"]')
      ;(button?.props.onClick as () => void)()
      await page.settle()
      expect(focused).toEqual(['thread-start-flow'])
      page.app.unmount()
    } finally {
      delete g.document
    }
  })

  test('has no panel for a thread with neither a spec nor a mock', async () => {
    const page = mountPage({
      thread: threadDetail({ kind: 'PROJECT', worktrees: [] }),
      mocksGet: jest.fn(async () => []),
    })
    await page.settle()
    expect(page.app.one('[data-testid="thread-spec-panel-marker"]')).toBeUndefined()
    page.app.unmount()
  })

  const mocksOnly = () => mountPage({
    thread: threadDetail({ kind: 'PROJECT', worktrees: [] }),
    mocksGet: jest.fn(async () => [mockDto()]),
    realSpecPanel: true,
  })
  const withDraft = () => mountPage({
    thread: threadDetail({ worktrees: [worktree({ latestSpecVersion: 1 })] }),
    mocksGet: jest.fn(async () => [mockDto()]),
    realSpecPanel: true,
  })
  const click = (page: ReturnType<typeof mountPage>, testid: string): void => {
    const onClick = page.app.one(`[data-testid="${testid}"]`)?.props.onClick as () => void
    onClick()
  }

  test('puts no approval bar under the panel of a thread with mocks and no spec', async () => {
    const page = mocksOnly()
    await page.settle()
    expect(page.app.one('[data-testid="spec-tab-mocks"]')).toBeDefined()
    expect(page.app.one('[data-testid="spec-pane-mocks"]')).toBeDefined()
    expect(page.app.one('[data-testid="thread-spec-approval-bar"]')).toBeUndefined()
    page.app.unmount()
  })

  test('keeps the approval bar on a thread with a spec', async () => {
    const page = withDraft()
    await page.settle()
    expect(page.app.one('[data-testid="spec-tab-spec"]')?.props['aria-selected']).toBe('true')
    expect(page.app.one('[data-testid="thread-spec-approval-bar"]')).toBeDefined()
    page.app.unmount()
  })

  describe('mock-publish: a skip line is shown once', () => {
    const skipped = (over: { panelCollapsed?: boolean } = {}) => mountPage({
      thread: threadDetail({
        worktrees: [
          // The bar lists a worktree with a draft; one without is only in the strip.
          worktree({ latestSpecVersion: 1, mockSkipReason: 'fetch_failed' }),
          worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', mockSkipReason: 'fetch_failed' }),
        ],
      }),
      realSpecPanel: true,
      ...over,
    })
    const rowLines = (page: ReturnType<typeof mountPage>): boolean[] => page.app.find('[data-testid="thread-worktree-row"]')
      .map(row => page.app.one('[data-testid="thread-worktree-mock-skip"]', row) !== undefined)

    test('in the bar, and not again in the row the bar lists', async () => {
      const page = skipped()
      await page.settle()
      expect(page.app.one('[data-testid="bundle-mock-skip-r1"]')).toBeDefined()
      expect(rowLines(page)).toEqual([false, true])
      page.app.unmount()
    })

    test('in the row while the panel is collapsed, which hides the bar', async () => {
      const page = skipped({ panelCollapsed: true })
      await page.settle()
      expect(rowLines(page)).toEqual([true, true])
      page.app.unmount()
    })

    test('in the row on a narrow screen, where the bar is only in the closed sheet', async () => {
      const host = globalThis as { window?: object }
      const original = host.window
      host.window = {
        ...original,
        matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
      }
      try {
        const page = skipped()
        await page.settle()
        expect(page.app.one('[data-testid="thread-spec-approval-bar"]')).toBeUndefined()
        expect(rowLines(page)).toEqual([true, true])
        page.app.unmount()
      }
      finally {
        host.window = original
      }
    })
  })

  test.each([
    ['Mocks', mocksOnly, 'fleet.mocks.tab'],
    ['Spec', withDraft, 'fleet.threads.specPanel.title'],
  ])('titles the phone opener and sheet %s', async (_label, mount, key) => {
    const page = mount()
    await page.settle()
    const [opener] = page.app.find('[data-testid="thread-spec-open"]')
    expect(page.app.textOf(opener)).toBe(key)
    click(page, 'thread-spec-open')
    await page.settle()
    const [sheet] = page.app.find('[data-testid="thread-spec-sheet"]')
    expect(page.app.textOf(sheet)).toContain(`${key}common.close`)
    page.app.unmount()
  })

  test("keeps the person's tab choice in the phone sheet", async () => {
    const page = mocksOnly()
    await page.settle()
    click(page, 'spec-tab-spec')
    await page.settle()
    click(page, 'thread-spec-open')
    await page.settle()
    expect(page.app.one('[data-testid="spec-tab-spec"]')?.props['aria-selected']).toBe('true')
    page.app.unmount()
  })
})
