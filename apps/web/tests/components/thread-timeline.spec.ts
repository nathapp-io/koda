import { describe, test, expect, jest } from '@jest/globals'
import * as Vue from 'vue'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mountSfc, webFile, loadSfc } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { uiStubs, i18nStub, enI18n, toastRecorder } from '../helpers/fleet-harness'
import type {
  ChatMessageDto,
  ThreadDetailDto,
  ToolSummaryEntry,
} from '~/lib/thread-types'
import type { FleetJobDto, FleetRunnerSummary } from '~/lib/fleet-types'

/**
 * US-006 AC1-AC13: the thread transcript components under components/fleet/threads/.
 *
 * B4-D1 is the security spine of these tests: assistant `content` is the ONE piece of
 * runner/agent text that reaches the DOM as HTML (through renderThreadMarkdown — sanitized,
 * images removed); user messages, `errorReason`, tool input/preview and question text are
 * interpolation-only. The sanitized HTML is asserted with a DOM-capable check: the v-html
 * string the component produced is parsed with a real HTML parser (@vue/compiler-dom parses
 * into an element/attribute tree), never by assuming mount-sfc's fake renderer parses
 * innerHTML into the tree it walks.
 *
 * The real apps/web/lib/markdown.ts (and the real renderThreadMarkdown once implemented) run
 * here; only the two heavyweight packages jest cannot load (marked, isomorphic-dompurify) are
 * replaced by the same minimal doubles tests/lib/markdown.spec.ts uses, extended with a
 * markdown-image rule so the image-removal behaviour is actually exercised.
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
      // Markdown images (before links, like marked): ![alt](src) -> <img src alt>.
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

// ── DOM-capable HTML assertions ────────────────────────────────────────────────────────────
//
// mount-sfc's fake renderer records v-html as an `innerHTML` prop and never parses it; these
// tests parse that string with a real HTML parser (@vue/compiler-dom) into an element tree.
const requireFromVue = createRequire(require.resolve('vue'))
const compilerDom = requireFromVue('@vue/compiler-dom') as {
  parse: (html: string) => { children: unknown[] }
}

interface HtmlNode {
  type: number
  tag?: string
  props?: Array<{ name?: string; value?: unknown }>
  children?: HtmlNode[]
  content?: string
}

interface HtmlElement {
  tag: string
  attrs: string[]
  /** Attribute values by name, so a test can read an `href` (@vue/compiler-dom parses `x="y"`). */
  attrValues: Record<string, string>
  text: string
  children: HtmlElement[]
}

/** An attribute value in the parsed tree: a string, or the parser's text node for `href="x"`. */
function attributeValue(prop: { value?: unknown }): string {
  const value = prop.value
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && 'content' in value) {
    return String((value as { content?: unknown }).content ?? '')
  }
  return ''
}

/** Every element of one HTML string: tag, attribute names/values and descendant text (a tiny DOM). */
function parsedElements(html: string): HtmlElement[] {
  const roots = compilerDom.parse(html).children as HtmlNode[]
  const visit = (node: HtmlNode): HtmlElement[] => {
    if (node.type !== 1 || node.tag === undefined || node.tag === '') return []
    const children = (node.children ?? []).flatMap(visit)
    const ownText = (node.children ?? [])
      .filter(c => c.type === 2 && c.content !== undefined)
      .map(c => c.content as string)
      .join('')
    return [
      {
        tag: node.tag,
        attrs: (node.props ?? []).map(p => p.name ?? ''),
        attrValues: Object.fromEntries((node.props ?? []).map(p => [p.name ?? '', attributeValue(p)])),
        text: ownText,
        children,
      },
      ...children,
    ]
  }
  return roots.flatMap(visit)
}

function textOfElement(element: HtmlElement): string {
  return element.text + element.children.map(textOfElement).join('')
}

/** Every `innerHTML` string a mounted component bound via v-html. */
function innerHtmlOf(app: { root: FakeNode }): string[] {
  const htmls: string[] = []
  const walk = (node: FakeNode): void => {
    if (typeof node.props.innerHTML === 'string') htmls.push(node.props.innerHTML as string)
    node.children.forEach(walk)
  }
  walk(app.root)
  return htmls
}

/** The parsed elements of everything the component rendered via v-html. */
function renderedElements(app: Mounted): HtmlElement[] {
  return innerHtmlOf(app).flatMap(parsedElements)
}

/** Elements of one tag in the fake renderer tree (native elements, not v-html content). */
function tagsIn(app: { root: FakeNode }, tag: string): FakeNode[] {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (node.tag === tag) found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  return found
}

/** The first element that carries an onClick handler (the chip's expand/collapse control). */
function clickFirst(app: Mounted): void {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (typeof node.props.onClick === 'function') found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  expect(found.length).toBeGreaterThan(0)
  ;(found[0].props.onClick as () => void)()
}

// ── fixtures ────────────────────────────────────────────────────────────────────────────────

const threadFile = webFile('components', 'fleet', 'threads', 'ThreadHeader.vue')
const timelineFile = webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue')
const messageFile = webFile('components', 'fleet', 'threads', 'ThreadMessage.vue')
const toolChipFile = webFile('components', 'fleet', 'threads', 'ThreadToolChip.vue')
const questionCardFile = webFile('components', 'fleet', 'threads', 'ThreadQuestionCard.vue')
const writeMarkerFile = webFile('components', 'fleet', 'threads', 'ThreadWriteMarker.vue')
const jobCardFile = webFile('components', 'fleet', 'threads', 'ThreadJobCard.vue')
const actionCardFile = webFile('components', 'fleet', 'threads', 'ThreadActionCard.vue')
const badgeFile = webFile('components', 'fleet', 'FleetJobStateBadge.vue')

const threadDetail = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 'th1',
  kind: 'REPO',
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
  tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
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

/**
 * thread-grow-in-place US-015: the last Publish or Discard is the worktree's, so a test that hands the thread a
 * `lastWrite` gets a REPO thread whose one worktree carries it.
 */
const threadWithWrite = (lastWrite: Record<string, unknown>, over: Record<string, unknown> = {}): ThreadDetailDto =>
  threadDetail({
    worktrees: [{
      id: 'tw1', threadId: 'th1', repoId: 'r1', repo: 'acme/app', feature: 'add-auth', baseRef: 'main',
      specPath: '.nax/features/add-auth/spec.md', writtenPaths: [], publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null, specPublished: false,
      lastWrite, stale: false, prUrl: null, prNumber: null, prError: null, prReviewJobId: null, prReviewError: null,
      handoff: over.handoff ?? { plan: null, run: null },
    }],
    ...over,
  })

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

const runner = (over: Record<string, unknown> = {}): FleetRunnerSummary => ({
  id: 'r1',
  name: 'wk-mac',
  os: 'linux',
  arch: 'x64',
  labels: [],
  enabled: true,
  online: true,
  profiles: [],
  threadBackends: { native: ['m1'], acp: [] },
  ...over,
})

const toolEntry = (over: Record<string, unknown> = {}): ToolSummaryEntry => ({
  callId: 'c1',
  name: 'search_repo',
  input: '',
  isError: null,
  preview: '',
  decidedBy: null,
  ...over,
})

// ── mount helpers ──────────────────────────────────────────────────────────────────────────

function mountMessage(message: ChatMessageDto): Mounted {
  return mountSfc(messageFile, {
    props: { message },
    components: uiStubs,
    globals: { useI18n: () => i18nStub() },
  })
}

function mountToolChip(entry: ToolSummaryEntry, messageStatus: string): Mounted {
  return mountSfc(toolChipFile, {
    props: { entry, messageStatus },
    components: uiStubs,
    globals: { useI18n: () => i18nStub() },
  })
}

/** US-005 (D292): the fixed instant the timeline's action cards count their expiry down from. */
const ACTION_NOW = new Date('2026-10-14T10:00:00.000Z')

function mountTimeline(
  thread: ThreadDetailDto,
  messages: ChatMessageDto[],
  extra: {
    jobs?: { plan: FleetJobDto | null; run: FleetJobDto | null }
    slug?: string
    isCreator?: boolean
    /** The action card's `t`, so a test can read the params the timeline handed it. */
    cardI18n?: (key: string, named?: Record<string, unknown>) => string
    /**
     * branch fix B5: the viewer's discard authority, as the page resolves it. The default is an any-row send holder, so
     * a test that is not about the gate sees the control a permitted viewer sees.
     */
    discardAuthority?: { userId: string | null; anyRow: boolean; ownRow: boolean }
    english?: boolean
    questionElsewhere?: boolean
  } = {},
): Mounted {
  // The timeline's children resolve under either the contract names (explicit imports) or the
  // Nuxt auto-import names a sub-directory component receives; register the real files for both.
  const translator = extra.english ? enI18n : i18nStub
  const realMessage = loadSfc(messageFile, { useI18n: () => translator() })
  const realCard = loadSfc(questionCardFile, { useI18n: () => i18nStub() })
  const realWrite = loadSfc(writeMarkerFile, { useI18n: () => i18nStub() })
  const realJob = loadSfc(jobCardFile, { useI18n: () => i18nStub() })
  // US-005: the action card is real too, so a card's own decision buttons are what a timeline test clicks.
  // The timeline tests never decide, so the card's approvals composable only needs an API object to build against.
  // `cardI18n` lets one test read the params the card was given (the time it counted down from).
  const realAction = loadSfc(actionCardFile, {
    useI18n: () => ({ t: extra.cardI18n ?? i18nStub().t, te: () => false }),
    useAppToast: () => toastRecorder(),
    useApi: () => ({ $api: { get: async () => ({}), post: async () => ({}) } }),
  })
  return mountSfc(timelineFile, {
    props: {
      thread, messages, isCreator: extra.isCreator ?? true, canAnswer: true,
      jobs: extra.jobs ?? { plan: null, run: null }, slug: extra.slug ?? 'web',
      questionElsewhere: extra.questionElsewhere ?? false,
      discardAuthority: extra.discardAuthority ?? { userId: 'u1', anyRow: true, ownRow: true },
    },
    components: {
      ...uiStubs,
      ThreadMessage: realMessage,
      FleetThreadsThreadMessage: realMessage,
      ThreadQuestionCard: realCard,
      FleetThreadsThreadQuestionCard: realCard,
      ThreadWriteMarker: realWrite,
      FleetThreadsThreadWriteMarker: realWrite,
      ThreadJobCard: realJob,
      FleetThreadsThreadJobCard: realJob,
      ThreadActionCard: realAction,
      FleetThreadsThreadActionCard: realAction,
      FleetJobStateBadge: loadSfc(badgeFile, { useI18n: () => i18nStub() }),
      NuxtLink: { name: 'StubNuxtLink', props: ['to'], setup: (p: { to: string }, { slots }: { slots: Record<string, () => unknown> }) => () => Vue.h('a', { href: p.to }, slots.default?.()) },
    },
    // D292: the timeline owns the clock its action cards count down on; a fixed one keeps the assertions stable.
    alias: { '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: Vue.ref(ACTION_NOW) }) } },
    globals: { useI18n: () => translator() },
  })
}

function mountHeader(thread: ThreadDetailDto, runners: FleetRunnerSummary[]): Mounted {
  return mountSfc(threadFile, {
    props: { thread, runners },
    components: uiStubs,
    globals: { useI18n: () => i18nStub() },
  })
}

// ── US-006: transcript components ──────────────────────────────────────────────────────────

describe('US-006 AC1-AC13: components/fleet/threads transcript components', () => {
  test('AC1: an assistant message whose content is **bold** renders a strong element with text bold', () => {
    const app = mountMessage(message({ content: '**bold**' }))

    const strong = renderedElements(app).find(element => element.tag === 'strong')
    expect(strong).toBeDefined()
    expect(strong && textOfElement(strong)).toBe('bold')
  })

  test('AC2: an assistant message whose content is <img src=x onerror=alert(1)> renders no element with an onerror attribute', () => {
    const app = mountMessage(message({ content: '<img src=x onerror=alert(1)>' }))

    const withOnError = renderedElements(app).filter(element => element.attrs.includes('onerror'))
    expect(withOnError).toEqual([])
  })

  test('AC3: a user message whose content is <b>hi</b> renders the literal text <b>hi</b> and no b element', () => {
    const app = mountMessage(message({ role: 'user', content: '<b>hi</b>' }))

    expect(app.text()).toContain('<b>hi</b>')
    expect(tagsIn(app, 'b')).toEqual([])
    expect(innerHtmlOf(app)).toEqual([])
  })

  test('AC4: an unknown errored-message reason renders generic text and never markup or the raw reason', () => {
    const app = mountMessage(message({ status: 'errored', errorReason: '<i>crashed</i>' }))

    expect(app.text()).toContain('fleet.threads.refusal.couldNotSend')
    expect(app.text()).not.toContain('<i>crashed</i>')
    expect(tagsIn(app, 'i')).toEqual([])
  })

  test('AC5: a streaming assistant message shows the streaming indicator', () => {
    const app = mountMessage(message({ status: 'streaming', content: 'Hi' }))

    expect(app.one('[data-testid="thread-streaming"]')).toBeDefined()
  })

  test('AC6: a ThreadToolChip explicitly denied by profile shows the fleet.threads.tool.denied label', () => {
    const app = mountToolChip(
      toolEntry({ name: 'search_repo', isError: true, decidedBy: 'profile', decision: 'deny' }),
      'streaming',
    )

    expect(app.text()).toContain('fleet.threads.tool.denied')
  })

  test('AC7: clicking a collapsed ThreadToolChip whose preview is <b>x</b> shows the literal text <b>x</b>', async () => {
    const app = mountToolChip(
      toolEntry({ name: 'search_repo', isError: null, decidedBy: null, preview: '<b>x</b>' }),
      'complete',
    )

    expect(app.text()).not.toContain('<b>x</b>')

    clickFirst(app)
    await Vue.nextTick()

    expect(app.text()).toContain('<b>x</b>')
    expect(tagsIn(app, 'b')).toEqual([])
  })

  test('AC8: ThreadTimeline with a thread whose session.contextReset is true shows the fleet.threads.detail.contextReset marker', () => {
    const app = mountTimeline(
      threadDetail({ session: { jobId: 'j1', state: 'closed', resumed: false, contextReset: true, reason: null, at: '2026-10-14T00:00:00.000Z' } }),
      [],
    )

    expect(app.text()).toContain('fleet.threads.detail.contextReset')
  })

  test('AC-11: questionElsewhere true with a pending question renders no ThreadQuestionCard', () => {
    const app = mountTimeline(
      threadDetail({ pendingQuestion: { requestId: 'q1', text: 'Which DB?', expiresAt: '' } }), [],
      { questionElsewhere: true },
    )
    expect(app.find('[data-testid="thread-question"]')).toHaveLength(0)
  })

  test('AC-12: questionElsewhere false with a pending question renders one ThreadQuestionCard', () => {
    const app = mountTimeline(
      threadDetail({ pendingQuestion: { requestId: 'q1', text: 'Which DB?', expiresAt: '' } }), [],
      { questionElsewhere: false },
    )
    expect(app.find('[data-testid="thread-question"]')).toHaveLength(1)
  })

  test('AC9: ThreadTimeline with a pending question shows the question text Which DB?', () => {
    const app = mountTimeline(
      threadDetail({ pendingQuestion: { requestId: 'q1', text: 'Which DB?', expiresAt: '2026-10-12T10:00:00Z' } }),
      [],
    )

    expect(app.text()).toContain('Which DB?')
  })

  test('AC10: ThreadHeader with runnerId r1 and an online runner wk-mac shows wk-mac with the fleet.common.online label', () => {
    const app = mountHeader(threadDetail({ runnerId: 'r1' }), [runner({ id: 'r1', name: 'wk-mac', online: true })])

    expect(app.text()).toContain('wk-mac')
    expect(app.text()).toContain('fleet.common.online')
  })

  test('AC11: ThreadHeader shows the cost text $0 / $5', () => {
    const app = mountHeader(threadDetail({ costUsd: '0', maxCostUsd: '5' }), [])

    expect(app.text()).toContain('$0 / $5')
  })

  test('AC12: an assistant message whose content is ![x](https://evil.example/a.png) renders no img element', () => {
    const app = mountMessage(message({ content: '![x](https://evil.example/a.png)' }))

    expect(renderedElements(app).filter(element => element.tag === 'img')).toEqual([])
  })

  test('AC13: ThreadHeader with nested skills shows both skill names spec-review and spec-writing', () => {
    const app = mountHeader(
      threadDetail({
        skills: [{
          sourceId: 's1',
          owner: 'o',
          repo: 'r',
          sha: 'abc',
          skills: [
            { name: 'spec-review', dir: 'skills/spec-review', description: '' },
            { name: 'spec-writing', dir: 'skills/spec-writing', description: '' },
          ],
        }],
      }),
      [],
    )

    expect(app.text()).toContain('spec-review')
    expect(app.text()).toContain('spec-writing')
  })
})
// ── US-007: the header shows the scope label instead of a feature branch for a PROJECT thread ──

describe('US-007 AC14-AC15: ThreadHeader scope label', () => {
  test('AC14: a PROJECT thread header shows the fleet.threads.kind.project label', () => {
    const app = mountHeader(
      threadDetail({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null, title: 'Project chat' }),
      [],
    )

    expect(app.text()).toContain('fleet.threads.kind.project')
  })

  test('AC15: a PROJECT thread header renders no feat/ text', () => {
    const app = mountHeader(
      threadDetail({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null, title: 'Project chat' }),
      [],
    )

    expect(app.text()).toContain('Project chat')
    expect(app.text()).not.toContain('feat/')
  })
})

describe('US-016 steered placement marker', () => {
  test('AC-6: a steered message placed in its turn renders the Steered mark', () => {
    const app = mountTimeline(threadDetail(), [
      message({ id: 'reply', seq: 2, role: 'assistant', turnId: 't1', content: 'reply' }),
      message({ id: 'steer', seq: 3, role: 'user', status: 'steered', turnId: 't1', content: 'change direction' }),
    ])
    expect(app.one('[data-testid="thread-steered-mark"]')).toBeDefined()
    app.unmount()
  })
})

// ── US-004: the timeline shows the latest write and the latest PLAN and RUN ────────────────

describe('US-004 AC-13: ThreadTimeline places the write marker and the job card among the messages', () => {
  test('AC-13: a thread with messages at 10:00 and 10:05, a published write at 10:02 and a PLAN queued at 10:06 renders the markers in order between the messages', () => {
    const planJob: FleetJobDto = {
      id: 'p1',
      projectId: 'p',
      repoId: 'r1',
      ref: 'feat/add-auth',
      command: 'PLAN',
      feature: 'add-auth',
      planFrom: null,
      profiles: [],
      maxCostUsd: '5',
      bashMode: 'raw',
      approvalTimeoutSec: 600,
      pendingApprovals: 0,
      selectorLabels: [],
      pinnedRunnerId: null,
      runnerId: null,
      leaseEpoch: 0,
      state: 'COMPLETED',
      stateReason: null,
      requestedById: 'u1',
      queuedAt: '2026-10-14T10:06:00.000Z',
      assignedAt: null,
      startedAt: null,
      finishedAt: null,
      cancelRequestedAt: null,
      naxRunId: null,
      naxLogRunId: null,
      naxCostRunId: null,
      progress: null,
      currentStoryId: null,
      currentPhase: null,
      costSpentUsd: '0.1200',
      lastHeartbeatAt: null,
      finishResult: null,
      escalationReason: null,
      exitCode: null,
      resultBranch: null,
      resultSha: null,
      resultPrUrl: null,
      wipPush: null,
      stories: null,
      storiesTruncated: false,
      postRun: null,
      scheduleId: null,
      coalescedCount: 0,
      workflow: null,
    }
    const app = mountTimeline(
      threadWithWrite(
        { kind: 'published', jobId: 'w1', at: '2026-10-14T10:02:00.000Z', sha: 'abcdef1234567', paths: ['a.md'], ignored: [] },
        { handoff: { plan: { jobId: 'p1', state: 'COMPLETED', stateReason: null }, run: null } },
      ),
      [
        message({ id: 'm1', role: 'user', content: 'first', createdAt: '2026-10-14T10:00:00.000Z' }),
        message({ id: 'm2', role: 'user', content: 'second', createdAt: '2026-10-14T10:05:00.000Z' }),
      ],
      { jobs: { plan: planJob, run: null }, slug: 'web' },
    )

    // The rendered order of the messages (`thread-message`) and the two markers, in document order.
    const order: string[] = []
    const walk = (node: FakeNode): void => {
      const id = node.props['data-testid']
      if (id === 'thread-message') order.push('thread-message')
      else if (id === 'thread-write-marker') order.push('thread-write-marker')
      else if (id === 'thread-job-card') order.push('thread-job-card')
      node.children.forEach(walk)
    }
    walk(app.root)
    expect(order).toEqual(['thread-message', 'thread-write-marker', 'thread-message', 'thread-job-card'])
  })
})

// ── fleet-s5b-koda-knowledge-core US-006: koda paths in an assistant message become links ────

describe('US-006 (koda knowledge) AC9: koda ticket paths in an assistant message', () => {
  test('AC9: Timeline mounted with slug sandbox renders the ticket path in the assistant message as a link to that path', () => {
    const app = mountTimeline(
      threadDetail(),
      [message({ role: 'assistant', content: 'see /sandbox/tickets/SB-3 for details' })],
      { slug: 'sandbox' },
    )

    const link = renderedElements(app).find(element => element.tag === 'a' && element.attrValues.href === '/sandbox/tickets/SB-3')
    expect(link).toBeDefined()
    expect(link && textOfElement(link)).toBe('/sandbox/tickets/SB-3')
  })

  test('AC9 (control): with another slug the same message stays plain text', () => {
    const app = mountTimeline(
      threadDetail(),
      [message({ role: 'assistant', content: 'see /sandbox/tickets/SB-3 for details' })],
      { slug: 'web' },
    )

    expect(renderedElements(app).filter(element => element.tag === 'a')).toEqual([])
    expect(innerHtmlOf(app).join('')).toContain('/sandbox/tickets/SB-3')
  })

  test('B1: a `>` inside a quoted attribute of an assistant message renders no element of that text', () => {
    // The branch-review B1 input: the path and the `<svg onload=…>` sit in a quoted attribute, so
    // the sanitized string must survive linkification unchanged and reach v-html as one span.
    const app = mountTimeline(
      threadDetail(),
      [message({ role: 'assistant', content: '<span title="> /sandbox/tickets/SB-3 <svg onload=alert(1)>">hello</span>' })],
      { slug: 'sandbox' },
    )

    const elements = renderedElements(app)
    expect(elements.filter(element => element.tag === 'svg')).toEqual([])
    expect(elements.flatMap(element => Object.keys(element.attrValues))).not.toContain('onload')
    expect(elements.filter(element => element.tag === 'span')[0].attrValues.title)
      .toBe('> /sandbox/tickets/SB-3 <svg onload=alert(1)>')
  })
})

// ── US-005: the thread's pending action cards (S5b 2aw-D11) ─────────────────────────────────

describe('US-005 AC-1-AC-5, AC-15: ThreadTimeline renders one action card per pending action', () => {
  const pendingAction = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'a1',
    approvalId: 'ap1',
    tool: 'write_doc',
    preview: 'Write docs/plan.md',
    projectSlug: 'acme',
    expiresAt: '2026-10-14T10:10:00.000Z',
    createdAt: '2026-10-14T09:59:00.000Z',
    ...over,
  })
  const twoActions = (): Record<string, unknown>[] => [
    pendingAction(),
    pendingAction({ id: 'a2', approvalId: 'ap2', tool: 'run_command', preview: 'Run the tests' }),
  ]
  const cards = (app: Mounted): FakeNode[] => app.find('[data-testid="thread-action"]')

  test('AC-1: two pending actions render two action cards', () => {
    const app = mountTimeline(threadDetail({ pendingActions: twoActions() }), [])

    expect(cards(app)).toHaveLength(2)
  })

  test('AC-2: with isCreator true and two linked actions every card shows an Approve button', () => {
    const app = mountTimeline(threadDetail({ pendingActions: twoActions() }), [], { isCreator: true })

    const found = cards(app)
    expect(found).toHaveLength(2)
    for (const card of found) expect(app.find('[data-testid="thread-action-approve"]', card)).toHaveLength(1)
    expect(app.find('[data-testid="thread-action-approve"]')).toHaveLength(2)
  })

  test('AC-3: with isCreator true and two linked actions every card shows a Reject button', () => {
    const app = mountTimeline(threadDetail({ pendingActions: twoActions() }), [], { isCreator: true })

    const found = cards(app)
    expect(found).toHaveLength(2)
    for (const card of found) expect(app.find('[data-testid="thread-action-reject"]', card)).toHaveLength(1)
    expect(app.find('[data-testid="thread-action-reject"]')).toHaveLength(2)
  })

  test('AC-4: with isCreator false every card shows the awaiting text and no Approve button', () => {
    const app = mountTimeline(threadDetail({ pendingActions: twoActions() }), [], { isCreator: false })

    const found = cards(app)
    expect(found).toHaveLength(2)
    for (const card of found) {
      expect(app.find('[data-testid="thread-action-awaiting"]', card)).toHaveLength(1)
      expect(app.find('[data-testid="thread-action-approve"]', card)).toHaveLength(0)
      expect(app.find('[data-testid="thread-action-reject"]', card)).toHaveLength(0)
    }
    expect(app.text()).toContain('fleet.threads.action.awaiting')
  })

  test('AC-5: an empty pendingActions renders no action card', () => {
    const app = mountTimeline(threadDetail({ pendingActions: [] }), [])

    expect(cards(app)).toHaveLength(0)
  })

  test('AC-15: a legacy payload without pendingActions renders no action card', () => {
    const app = mountTimeline(threadDetail(), [])

    expect(cards(app)).toHaveLength(0)
    expect(app.find('[data-testid="thread-action-approve"]')).toHaveLength(0)
  })

  test('the cards sit below the question card and above the transcript entries (2aw-D11)', () => {
    const app = mountTimeline(
      threadDetail({
        pendingQuestion: { requestId: 'q1', text: 'Which DB?', expiresAt: '2026-10-14T10:30:00.000Z' },
        pendingActions: twoActions(),
      }),
      [message({ id: 'm1', role: 'user', content: 'first' })],
    )

    const order: string[] = []
    const walk = (node: FakeNode): void => {
      const id = node.props['data-testid']
      if (id === 'thread-question' || id === 'thread-action' || id === 'thread-message') order.push(String(id))
      node.children.forEach(walk)
    }
    walk(app.root)
    expect(order).toEqual(['thread-question', 'thread-action', 'thread-action', 'thread-message'])
  })

  test('the timeline gives each card its own clock, action and creator flag (2aw-D11)', () => {
    const seen: string[] = []
    const record = (key: string, named: Record<string, unknown> = {}): string => {
      seen.push(`${key} ${JSON.stringify(named)}`)
      return key
    }
    const app = mountTimeline(threadDetail({ pendingActions: twoActions() }), [], { isCreator: true, cardI18n: record })

    // expiresAt is 10:10 and the timeline's clock is fixed at 10:00, so each card counted 10:00 down.
    expect(seen.filter(row => row.startsWith('fleet.threads.action.expiresIn'))).toEqual([
      'fleet.threads.action.expiresIn {"time":"10:00"}',
      'fleet.threads.action.expiresIn {"time":"10:00"}',
    ])
    // Each card was given its own action, and the creator is offered both decisions on each.
    expect(seen.filter(row => row.startsWith('fleet.threads.action.title'))).toEqual([
      'fleet.threads.action.title {"tool":"write_doc"}',
      'fleet.threads.action.title {"tool":"run_command"}',
    ])
    expect(app.find('[data-testid="thread-action-approve"]')).toHaveLength(2)
  })
})

/**
 * thread-steer US-007: the timeline is the only path from a waiting message's Discard control to the page. The real
 * ThreadMessage renders the control; the timeline has to relay the message id up, and the page runs the scope-aware
 * controller action from it.
 */
describe('US-007 thread-steer: the timeline relays a message discard', () => {
  test('US-007 AC-8: clicking Discard on a waiting message emits discard with the message id', () => {
    const app = mountTimeline(threadDetail(), [
      message({ id: 'm1', seq: 1, status: 'complete', content: 'first' }),
      message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', content: 'also fix the tests' }),
    ])

    const discard = app.one('[data-testid="thread-message-discard"]')
    expect(discard).toBeDefined()
    if (typeof discard?.props.onClick !== 'function') throw new Error('the Discard control has no click handler')
    ;(discard.props.onClick as () => void)()

    expect(app.emitted('discard')).toEqual([['m2']])
    app.unmount()
  })
})

/**
 * branch fix B5: the page resolves who may discard, and the timeline hands each row that answer. A reader without the
 * send key sees no control at all, and an own-row holder sees it only on the messages they wrote — the API refuses the
 * other clicks, but the control must not be offered.
 */
describe('B5: the transcript only offers Discard to the viewers who may use it', () => {
  const waiting = (authorUserId: string): ChatMessageDto =>
    message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', content: 'waiting one', authorUserId })

  test('a viewer without the send key sees no Discard on a waiting message', () => {
    const app = mountTimeline(threadDetail(), [waiting('u1')], {
      discardAuthority: { userId: 'u1', anyRow: false, ownRow: false },
    })

    expect(app.one('[data-testid="thread-message-state-label"]')).toBeDefined()
    expect(app.one('[data-testid="thread-message-discard"]')).toBeUndefined()
    app.unmount()
  })

  test('an own-row holder sees no Discard on a message another author wrote', () => {
    const app = mountTimeline(threadDetail(), [waiting('someone-else')], {
      discardAuthority: { userId: 'u1', anyRow: false, ownRow: true },
    })

    expect(app.one('[data-testid="thread-message-discard"]')).toBeUndefined()
    app.unmount()
  })

  test('an own-row holder sees Discard on their own waiting message', () => {
    const app = mountTimeline(threadDetail(), [waiting('u1')], {
      discardAuthority: { userId: 'u1', anyRow: false, ownRow: true },
    })

    expect(app.one('[data-testid="thread-message-discard"]')).toBeDefined()
    app.unmount()
  })

  test('an any-row holder sees Discard on another author\'s waiting message', () => {
    const app = mountTimeline(threadDetail(), [waiting('someone-else')], {
      discardAuthority: { userId: 'u1', anyRow: true, ownRow: true },
    })

    expect(app.one('[data-testid="thread-message-discard"]')).toBeDefined()
    app.unmount()
  })
})

describe('US-002 ThreadTimeline activity', () => {
  test('AC-12: starting activity is accessible and the transcript last child', () => {
    const app = mountTimeline(threadDetail(), [message({ role: 'user', status: 'pending' })], { english: true })
    const activity = app.one('[data-testid="thread-activity"]')
    expect(activity?.props.role).toBe('status')
    expect(app.text()).toContain('Starting agent…')
    const viewport = app.one('[data-testid="thread-timeline"]')
    const transcript = viewport?.children[0]
    expect(transcript?.children.at(-1)?.props['data-testid']).toBe('thread-activity')
    app.unmount()
  })
  test('AC-13: working activity renders and completed messages have no activity', () => {
    const working = mountTimeline(threadDetail(), [message({ status: 'streaming', content: '' })], { english: true })
    expect(working.text()).toContain('Working…')
    working.unmount()
    const complete = mountTimeline(threadDetail(), [message({ role: 'user', status: 'complete' })])
    expect(complete.one('[data-testid="thread-activity"]')).toBeUndefined()
    complete.unmount()
  })
})

/**
 * US-003: the transcript owns the thread page's only scroll area. The timeline's first root is the flexible item
 * (`flex-1` with a `min-h-64` floor) that the page's flex column hands the remaining height to, and its
 * `thread-timeline` viewport fills that item and carries the themed scrollbar. The follow/Latest logic is untouched,
 * so AC-5 and AC-6 repeat its two contract points against the re-sized viewport.
 */
describe('US-003 the transcript fills the page and scrolls alone', () => {
  const classesOf = (node: FakeNode): string[] => String(node.props.class ?? '').split(/\s+/).filter(Boolean)
  const found = (node: FakeNode | undefined, what: string): FakeNode => {
    if (node === undefined) throw new Error(`missing ${what}`)
    return node
  }
  /** The timeline's own root nodes: its fragment's top-level elements, `#text` and `#comment` excluded. */
  const rootElements = (app: Mounted): FakeNode[] =>
    app.root.children.filter(child => child.tag !== '#text' && child.tag !== '#comment')
  /** The committed en copy for a key, read straight out of the locale file (never a `t` stub). */
  const localeValue = (key: string): string => {
    const locale = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/en.json'), 'utf-8')) as Record<string, unknown>
    return key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale) as string
  }
  /** A fake viewport with the layout boxes jsdom never computes, plus the `focus()` Latest calls. */
  const scrollable = (node: FakeNode): FakeNode & { scrollTop: number; scrollHeight: number; clientHeight: number } => {
    Object.assign(node, { scrollTop: 0, clientHeight: 500, scrollHeight: 2000, focus: jest.fn() })
    return node as FakeNode & { scrollTop: number; scrollHeight: number; clientHeight: number }
  }

  test('AC-3: the first root is the flexible item and its thread-timeline viewport fills it', () => {
    const app = mountTimeline(threadDetail(), [message({ content: 'hello' })])

    const firstRoot = rootElements(app)[0]
    expect(classesOf(found(firstRoot, 'the timeline first root'))).toEqual(
      expect.arrayContaining(['flex-1', 'min-h-64']),
    )

    const viewport = found(app.one('[data-testid="thread-timeline"]'), 'the thread-timeline viewport')
    const viewportClasses = classesOf(viewport)
    expect(viewportClasses).toEqual(expect.arrayContaining(['h-full', 'overflow-y-auto']))
    expect(viewportClasses.filter(name => name.startsWith('max-h-'))).toEqual([])
    // The viewport still lives inside that first root, so the flex budget reaches it.
    expect(rootElements(app)[0]?.children).toContain(viewport)
    app.unmount()
  })

  test('AC-4: the viewport carries the themed thin scrollbar and the dark color-scheme opt-in', () => {
    const app = mountTimeline(threadDetail(), [message({ content: 'hello' })])

    const viewportClasses = classesOf(found(app.one('[data-testid="thread-timeline"]'), 'the thread-timeline viewport'))
    expect(viewportClasses).toEqual(expect.arrayContaining([
      '[scrollbar-width:thin]',
      '[scrollbar-color:hsl(var(--border))_transparent]',
      'dark:[color-scheme:dark]',
    ]))
    app.unmount()
  })

  test('AC-5: the resize keeps the viewport tabbable and labelled from the en locale', () => {
    const app = mountTimeline(threadDetail(), [message({ content: 'hello' })], { english: true })

    const viewport = found(app.one('[data-testid="thread-timeline"]'), 'the thread-timeline viewport')
    expect(viewport.props.tabindex).toBe('0')
    expect(viewport.props['aria-label']).toBe(localeValue('fleet.threads.timeline.transcriptLabel'))
    app.unmount()
  })

  test('US-011 AC-5, AC-6, AC-7: follow moves to the bottom, hides Latest, and leaves focus alone', async () => {
    const active = { id: 'unchanged' }
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const app = mountTimeline(threadDetail(), [message({ content: 'hello' })])
    try {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: { activeElement: active } })
      const viewport = scrollable(found(app.one('[data-testid="thread-timeline"]'), 'viewport'))
      ;(viewport.props.onScroll as () => void)()
      await Vue.nextTick()
      expect(app.one('[data-testid="thread-latest"]')).toBeDefined()
      const follow = app.exposed?.follow
      expect(typeof follow).toBe('function')
      ;(follow as () => void)()
      await Vue.nextTick()
      expect(viewport.scrollTop).toBe(viewport.scrollHeight)
      expect(app.one('[data-testid="thread-latest"]')).toBeUndefined()
      expect(document.activeElement).toBe(active)
    } finally {
      app.unmount()
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, 'document')
      else Object.defineProperty(globalThis, 'document', descriptor)
    }
  })

  test('AC-6: a scrolled-away viewport offers Latest, and Latest jumps to the bottom', async () => {
    const app = mountTimeline(threadDetail(), [message({ content: 'hello' })])

    const viewport = scrollable(found(app.one('[data-testid="thread-timeline"]'), 'the thread-timeline viewport'))
    // A 2000 px transcript in a 500 px viewport, scrolled to the top: 1500 px away from the bottom.
    expect(app.one('[data-testid="thread-latest"]')).toBeUndefined()

    ;(viewport.props.onScroll as () => void)()
    await Vue.nextTick()

    const latest = found(app.one('[data-testid="thread-latest"]'), 'the thread-latest control')
    ;(latest.props.onClick as () => void)()
    await Vue.nextTick()

    expect(viewport.scrollTop).toBe(viewport.scrollHeight)
    expect(app.one('[data-testid="thread-latest"]')).toBeUndefined()
    app.unmount()
  })
})

/**
 * US-006: the write marker links the commit of the publish it names. The web knows a repository's address only
 * through its pull request, so the link is made from that worktree's own `prUrl`: a thread whose two worktrees both
 * published shows one link, the second worktree's.
 */
describe('US-006 the write marker links the commit of its publish', () => {
  const worktreeRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'tw1', threadId: 'th1', repoId: 'r1', repo: 'acme/app', feature: 'add-auth', baseRef: 'main',
    specPath: '.nax/features/add-auth/spec.md', writtenPaths: [], publishedSha: null, mocksAhead: false,
    mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null, specPublished: false, stale: false,
    prUrl: null, prNumber: null, prError: null, prReviewJobId: null, prReviewError: null,
    handoff: { plan: null, run: null },
    ...over,
  })
  const published = (jobId: string, atIso: string): Record<string, unknown> =>
    ({ kind: 'published', jobId, at: atIso, sha: 'abcdef1234567', paths: ['a.md'], ignored: [] })
  /** Two worktrees that each published; only the second has a pull request. */
  const twoWorktrees = (): ThreadDetailDto => threadDetail({
    worktrees: [
      worktreeRow({ id: 'tw1', repoId: 'r1', lastWrite: published('w1', '2026-10-14T10:02:00.000Z') }),
      worktreeRow({
        id: 'tw2', repoId: 'r2', repo: 'acme/lib', prUrl: 'https://github.com/acme/lib/pull/9',
        lastWrite: published('w2', '2026-10-14T10:03:00.000Z'),
      }),
    ],
  })

  test('AC-11: the timeline renders one thread-write-marker-commit, with the address made from that worktree prUrl', () => {
    const app = mountTimeline(twoWorktrees(), [])

    expect(app.find('[data-testid="thread-write-marker"]')).toHaveLength(2)
    const links = app.find('[data-testid="thread-write-marker-commit"]')
    expect(links).toHaveLength(1)
    expect(links[0].props.href).toBe('https://github.com/acme/lib/commit/abcdef1234567')
    app.unmount()
  })

  test('AC-12: thread-write-marker-commit has target _blank and rel noopener noreferrer', () => {
    const app = mountTimeline(twoWorktrees(), [])

    const link = app.one('[data-testid="thread-write-marker-commit"]')
    expect(link?.props.target).toBe('_blank')
    expect(link?.props.rel).toBe('noopener noreferrer')
    expect(app.textOf(link as FakeNode)).toBe('fleet.threads.handoff.markerCommit')
    app.unmount()
  })
})
