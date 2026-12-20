import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { dirname } from 'node:path'
import { h, nextTick, ref, watch } from 'vue'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import zhJson from '../../i18n/locales/zh.json'
import type { ApprovalRequestDetail } from '../../lib/approval-requests'

/**
 * The real `ApprovalInputPreview` (AC-5, AC-14) renders Markdown through the production sanitizer,
 * and `isomorphic-dompurify` requires jsdom, one of whose dependencies is ESM-only: jest's runtime
 * cannot parse it, node's own loader can. So jsdom is loaded through node here — the same bootstrap
 * `tests/components/approval-input-preview.spec.ts` uses — and its window is installed globally, which
 * makes the sanitizer take its browser branch instead of requiring jsdom again. The mounts below still
 * render through the harness's own node renderer, not through a DOM.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sanitizerEntry = require.resolve('isomorphic-dompurify')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const jsdomEntry = require.resolve('jsdom', { paths: [dirname(sanitizerEntry)] })
const nodeLoader = (require('module') as { Module: { _load: (id: string, parent: unknown, isMain: boolean) => unknown } }).Module
const { JSDOM } = nodeLoader._load(jsdomEntry, null, false) as {
  JSDOM: new (html: string, options?: { url?: string }) => { window: Window & typeof globalThis }
}
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'MouseEvent', 'navigator']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
}

/**
 * `marked` is ESM-only, so the shared preview cannot load it under jest's CommonJS runtime. The double
 * carries the same string rules `tests/lib/markdown.spec.ts` uses; the sanitizer stays the real one.
 * Only the tests that mount the real `ApprovalInputPreview` reach it — the rest stub the preview and
 * assert on the props it was handed (US-006 AC-2).
 */
jest.mock('marked', () => {
  const render = (input: string): string => String(input ?? '')
    .replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*([^*/]|$)/g, '$1<em>$2</em>$3')
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img src="$2" alt="$1">')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^(?!<[a-z])(.*\S.*)$/gm, '<p>$1</p>')
  return { __esModule: true, marked: { parse: (input: string) => render(input) } }
})

const file = (name: string) => webFile('components', 'fleet', 'threads', name + '.vue')
const previewFile = webFile('components', 'approvals', 'ApprovalInputPreview.vue')
const expiresAt = '2099-01-01T00:00:00Z'
const approval = { requestId: 'r1', tool: 'shell', summary: 'Run tests', command: 'bun test', expiresAt }
const action = { id: 'a1', approvalId: 'linked', tool: 'write_doc', projectSlug: 'pulse', preview: 'Edit README', expiresAt }
const secondAction = { ...action, id: 'a2', approvalId: 'linked2', preview: 'Edit NOTES' }
const thirdAction = { ...action, id: 'a4', approvalId: 'linked4', preview: 'Edit CHANGELOG' }
const fourthAction = { ...action, id: 'a5', approvalId: 'linked5', preview: 'Edit NOTES-2' }
/** US-006 AC-3: an action `propose` never linked to an approval has no frozen input to read. */
const legacyAction = { ...action, id: 'a3', approvalId: null, preview: 'Legacy action' }

/** One authorized frozen edit, shaped as `GET /approvals/:id` answers it (US-002 enrichment included). */
const detailFor = (id: string, over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail => ({
  id,
  projectId: 'p1',
  actorType: 'USER',
  actorId: 'u1',
  onBehalfOfType: null,
  onBehalfOfId: null,
  origin: 'assistant',
  redeem: false,
  requiredMode: 'human',
  status: 'pending',
  satisfiedBy: null,
  approverType: null,
  approverId: null,
  expiresAt,
  decidedAt: null,
  settledAt: null,
  createdAt: expiresAt,
  permissionKey: 'ticket.update',
  input: {
    projectId: 'p1',
    threadId: null,
    jobId: null,
    args: {
      ref: 'KOD-42',
      description: `**Reconnect** keeps failing · ${'long-token-'.repeat(30)}`,
      priority: 'HIGH',
    },
  },
  result: null,
  details: { ticketBefore: { description: 'Reconnect fails', priority: 'MEDIUM' } },
  decisions: [],
  ...over,
})

type Tree = Record<string, unknown>

/** The real en/zh copy, interpolated: what the browser would show, not a raw key. */
function localeI18n(tree: Tree) {
  const lookup = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node as Tree | undefined)?.[part], tree)
  const t = (key: string, named: Record<string, unknown> = {}): string => {
    const value = lookup(key)
    if (typeof value !== 'string') return key
    return value.replace(/\{(\w+)\}/g, (match, name: string) => (name in named ? String(named[name]) : match))
  }
  return { t, te: (key: string) => lookup(key) !== undefined }
}

/**
 * The recording double for the shared preview (US-006 AC-2): every detail it was handed, in order,
 * and the id it rendered — so a test can tell one card's preview from another's.
 */
function previewStub(): { component: unknown; seen: unknown[] } {
  const seen: unknown[] = []
  const component = {
    name: 'StubApprovalInputPreview',
    props: ['detail', 'showRaw'],
    setup(props: { detail?: unknown }) {
      watch(() => props.detail, (value) => {
        if (value !== null && value !== undefined) seen.push(value)
      }, { immediate: true })
      return () => h('x-stub-approval-preview', {
        'data-testid': 'shared-preview',
        'data-detail-id': (props.detail as { id?: string } | null | undefined)?.id ?? '',
      })
    },
  }
  return { component, seen }
}

/** The real US-004/US-005 preview, for the tests that assert on its raw disclosure and its layout. */
const realPreview = (): { component: unknown; seen: unknown[] } => ({
  component: loadSfc(previewFile, { useI18n: () => enI18n() }),
  seen: [],
})

interface SetupOptions {
  /** The detail client behind `useApprovalInbox().get`, spied for the read trace (US-006 AC-1). */
  get?: jest.Mock
  /** Which `ApprovalsApprovalInputPreview` the tree renders: the recording stub, or the real one. */
  preview?: { component: unknown; seen: unknown[] }
  /** The translator every component in the tree uses. */
  i18n?: () => { t: (key: string, named?: Record<string, unknown>) => string; te: (key: string) => boolean }
}

/** Every app this file mounted: a failing assertion must not leave the countdown interval running. */
const mountedApps: Mounted[] = []

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount()
})

function setup(overrides: Record<string, unknown> = {}, options: SetupOptions = {}) {
  const lookup = options.get ?? jest.fn(async (id: string) => detailFor(id))
  const preview = options.preview ?? previewStub()
  const i18n = options.i18n ?? enI18n
  const globals = { useI18n: () => i18n(), useAppToast: () => toastRecorder() }
  const submit = jest.fn(async () => undefined)
  const decide = jest.fn(async () => ({ ok: true }))
  const app = mountSfc(file('ThreadReview'), {
    globals,
    alias: {
      '~/composables/useApprovalRequests': { useApprovalRequests: () => ({ decide: submit }) },
    },
    components: {
      ...uiStubs,
      ApprovalsApprovalInputPreview: preview.component,
      FleetThreadsThreadActionCard: loadSfc(file('ThreadActionCard'), globals, {
        '~/composables/useApprovalRequests': { useApprovalRequests: () => ({ decide: submit }) },
        '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: lookup }) },
      }),
      FleetThreadsThreadApprovalCard: loadSfc(file('ThreadApprovalCard'), globals, {
        '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: lookup, approvalRequestsVersion: ref(0) }) },
      }),
    },
    props: { isCreator: true, canAnswer: true, actions: [action], approvals: [approval], decide, ...overrides },
  })
  mountedApps.push(app)
  const all = (id: string) => app.find('[data-testid="' + id + '"]')
  const one = (id: string) => all(id)[0]
  const text = (id: string): string => {
    const found = one(id)
    return found === undefined ? '' : app.textOf(found)
  }
  async function click(id: string, index = 0) {
    await (all(id)[index]?.props.onClick as () => unknown)()
    await nextTick()
  }
  /** Lets a read's promise, its `finally` and the re-render it triggers drain. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await nextTick()
    }
  }
  return { app, all, one, text, click, settle, submit, decide, lookup, preview, i18n: i18n() }
}

/** The ids of the rendered shared previews, in tree order: which card shows what. */
const previewIds = (app: Mounted): string[] =>
  app.find('[data-testid="shared-preview"]').map((node) => String(node.props['data-detail-id'] ?? ''))

/** A promise the test settles by hand, for the late and mismatched answers of AC-7. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

describe('thread review', () => {
  test('surfaces runner refusal after advancing away from a queued request', async () => {
    const { app, click, one } = setup()
    await click('review-next')
    await click('thread-approval-approve')
    await nextTick()
    expect(one('review-prev')?.props.disabled).toBe(true)
    const delivery = { decision: 'allow', result: 'rejected', detail: 'Refused', at: expiresAt }
    app.setProps({ approvals: [{ ...approval, delivery }] })
    await nextTick()
    await nextTick()
    expect(one('review-rejections')?.props.role).toBe('alert')
    expect(one('review-all')).toBeUndefined()
    app.unmount()
  })

  test('individual decisions recheck the deadline even between clock ticks', async () => {
    const { app, click, submit, decide } = setup()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt))
    try {
      await click('thread-action-approve')
      await click('review-next')
      await click('thread-approval-deny')
      expect(submit).not.toHaveBeenCalled()
      expect(decide).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
      app.unmount()
    }
  })

  test('cancelling confirmation preserves the current request without deciding', async () => {
    const { app, click, one, submit, decide } = setup()
    await click('review-next')
    await click('review-all')
    await click('review-cancel')
    expect(one('review-next')?.props.disabled).toBe(true)
    expect(submit).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
    app.unmount()
  })

  test('browses without submitting, confirms both kinds, keeps the runner queued', async () => {
    const { app, click, one, submit, decide } = setup()
    await click('review-next')
    expect(one('review-next')?.props.disabled).toBe(true)
    await click('review-prev')
    await click('review-all')
    expect(submit).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
    expect(one('thread-action-approve')).toBeUndefined()
    await click('review-confirm')
    expect(submit).toHaveBeenCalledWith('a1', 'approve')
    expect(decide).toHaveBeenCalledWith('r1', 'allow')
    expect(one('thread-approval-queued')).toBeDefined()
    expect(one('review-all')).toBeUndefined()
    app.unmount()
  })

  test('a failed refresh after acceptance stops the batch and excludes the queued request from a second batch', async () => {
    const decide = jest.fn(async (id: string) => ({ ok: true, refreshFailed: id === 'r1' }))
    const { app, click, one } = setup({
      actions: [], decide, approvals: [approval, { ...approval, requestId: 'r2' }, { ...approval, requestId: 'r3' }],
    })
    await click('review-all')
    await click('review-confirm')
    expect(decide.mock.calls).toEqual([['r1', 'allow']])
    expect(one('thread-approval-retry')?.props.disabled).toBe(true)
    await click('review-all')
    await click('review-confirm')
    expect(decide.mock.calls).toEqual([['r1', 'allow'], ['r2', 'allow'], ['r3', 'allow']])
    app.unmount()
  })

  test('a policy-held runner request is excluded from approve all', async () => {
    const answer = jest.fn(async (id: string) => id === 'r1'
      ? { ok: false, pendingApproval: 'held-1' }
      : { ok: true })
    const { app, click } = setup({ decide: answer, approvals: [approval, { ...approval, requestId: 'r2' }] })
    await click('review-next')
    await click('thread-approval-approve')
    await click('review-all')
    await click('review-confirm')
    expect(answer.mock.calls).toEqual([['r1', 'allow'], ['r2', 'allow']])
    app.unmount()
  })

  test('a queued runner request is never sent again by approve all', async () => {
    const { app, click, decide } = setup({ approvals: [approval, { ...approval, requestId: 'r2' }] })
    await click('review-next')
    await click('thread-approval-approve')
    await click('review-all')
    await click('review-confirm')
    expect(decide.mock.calls).toEqual([['r1', 'allow'], ['r2', 'allow']])
    app.unmount()
  })

  test('changed command invalidates the frozen review', async () => {
    const { app, click, one, submit, decide } = setup()
    await click('review-all')
    app.setProps({ approvals: [{ ...approval, command: 'bun run build' }] })
    await nextTick()
    expect(one('review-confirm')?.props.disabled).toBe(true)
    await click('review-confirm')
    expect(submit).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
    app.unmount()
  })

  test('rechecks the next request if the thread refreshes during a batch', async () => {
    const { app, click, submit, decide } = setup()
    submit.mockImplementationOnce(async () => {
      app.setProps({ approvals: [{ ...approval, command: 'bun run build' }] })
      await nextTick()
      return undefined
    })
    await click('review-all')
    await click('review-confirm')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(decide).not.toHaveBeenCalled()
    expect(app.text()).toContain('Stopped')
    app.unmount()
  })

  test('B13: unmounting the standalone review cancels its batch before the next request', async () => {
    let releaseFirst: (value: unknown) => void = () => undefined
    const decide = jest.fn((id: string) => id === 'r1'
      ? new Promise((resolve) => { releaseFirst = resolve })
      : Promise.resolve({ ok: true }))
    const m = setup({ actions: [], decide, approvals: [approval, { ...approval, requestId: 'r2' }] })
    await m.click('review-all')
    const confirm = m.one('review-confirm')
    expect(confirm).toBeDefined()
    const running = (confirm?.props.onClick as () => Promise<void>)()
    await new Promise((resolve) => { setImmediate(resolve) })
    expect(decide.mock.calls).toEqual([['r1', 'allow']])

    // Without a page-owned coordinator the review is the owning scope, so leaving disposes the batch.
    m.app.unmount()
    releaseFirst({ ok: true })
    await running
    await m.settle()

    expect(decide.mock.calls).toEqual([['r1', 'allow']])
  })

  test('stops at a refusal and does not send the following request', async () => {
    const { app, click, submit, decide } = setup()
    submit.mockRejectedValueOnce(new Error('refused'))
    await click('review-all')
    await click('review-confirm')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(decide).not.toHaveBeenCalled()
    expect(app.text()).toContain('Stopped')
    app.unmount()
  })

  test.each([{ canAnswer: false }, { isCreator: false }, { actions: [{ ...action, approvalId: null }] },
    { approvals: [{ ...approval, expiresAt: '2020-01-01T00:00:00Z' }] }])('excludes unauthorized or unavailable decisions %o', (props) => {
    const { app, one } = setup(props)
    expect(one('review-all')).toBeUndefined()
    app.unmount()
  })
})

describe('US-006 AC-1: the detail read trace', () => {
  test('mounting linked cards and navigating reads nothing; one explicit expansion reads exactly that action', async () => {
    const m = setup({ actions: [action, secondAction, thirdAction], approvals: [] })
    await m.settle()

    // Mounting three linked cards reads nothing: there is no mount-time prefetch.
    expect(m.lookup).not.toHaveBeenCalled()

    // A hidden, inactive card cannot read even if its control is activated.
    await m.click('thread-action-review-input', 1)
    await m.settle()
    expect(m.lookup).not.toHaveBeenCalled()

    // Selection alone is not a read either.
    await m.click('review-next')
    await m.settle()
    expect(m.lookup).not.toHaveBeenCalled()
    await m.click('thread-action-review-input', 2)
    await m.settle()
    expect(m.lookup).not.toHaveBeenCalled()

    // The activated request reads itself, once.
    await m.click('thread-action-review-input', 1)
    await m.settle()
    expect(m.lookup.mock.calls).toEqual([['a2']])
    expect(m.lookup).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })
})

describe('US-006 AC-2: the shared preview receives the detail', () => {
  test('the expanded action hands the matching authorized detail to ApprovalInputPreview', async () => {
    const m = setup({ actions: [action, secondAction], approvals: [] })
    await m.settle()

    await m.click('thread-action-review-input', 0)
    await m.settle()

    expect(previewIds(m.app)).toEqual(['a1'])
    expect(m.preview.seen).toEqual([detailFor('a1')])
    m.app.unmount()
  })
})

describe('US-003 AC-9: the thread surface shows submitted leftovers too', () => {
  test('an expanded edit card renders the fields its comparison does not lay out', async () => {
    const detail = detailFor('a1', {
      input: {
        projectId: 'p1',
        threadId: null,
        jobId: null,
        args: { ref: 'KOD-42', description: '**Reconnect** keeps failing', priority: 'HIGH', notify: 'mei' },
      },
    })
    const m = setup({ actions: [action], approvals: [] }, { get: jest.fn(async () => detail), preview: realPreview() })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()

    // The same shared preview, the same evidence: the comparison's own fields plus what else was frozen.
    expect(m.one('approval-preview-field-priority')).toBeDefined()
    const remainder = m.one('approval-preview-edit-remainder')
    expect(remainder).toBeDefined()
    expect(m.app.textOf(remainder as FakeNode)).toContain('notify mei')
    m.app.unmount()
  })
})

describe('US-006 AC-3: legacy actions are never read', () => {
  test('an action with a null approvalId offers no input control and triggers no lookup', async () => {
    const m = setup({ actions: [legacyAction, action], approvals: [] })
    await m.settle()

    // Only the linked card has the control: a legacy action has no frozen input to read.
    expect(m.all('thread-action-review-input')).toHaveLength(1)
    expect(m.lookup).not.toHaveBeenCalled()
    // The masked summary a legacy card has always shown is still there.
    expect(m.text('thread-action-preview')).toBe('Legacy action')

    // The one control belongs to the linked card: activating it — once that card is the selected one — reads a1.
    await m.click('review-next')
    await m.click('thread-action-review-input')
    await m.settle()
    expect(m.lookup.mock.calls).toEqual([['a1']])
    m.app.unmount()
  })
})

describe('US-006 AC-4: a refused read keeps the masked text', () => {
  test('a denied detail keeps the card readable and reports the failure', async () => {
    const lookup = jest.fn(async () => {
      throw { status: 403, data: { message: 'Forbidden' } }
    })
    const m = setup({ actions: [action], approvals: [] }, { get: lookup })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()

    expect(m.text('thread-action-preview')).toBe('Edit README')
    expect(m.text('thread-action-input-failed')).toBe(m.i18n.t('fleet.threads.action.inputFailed'))
    expect(m.one('shared-preview')).toBeUndefined()
    m.app.unmount()
  })
})

describe('US-006 AC-5: no raw disclosure without an authorized detail', () => {
  test('a failed read exposes no raw input; the same card on a successful read shows one closed disclosure', async () => {
    const lookup = jest.fn()
      .mockRejectedValueOnce(new Error('Forbidden'))
      .mockResolvedValueOnce(detailFor('a1'))
    const m = setup({ actions: [action], approvals: [] }, { get: lookup, preview: realPreview() })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()

    expect(m.one('thread-action-input-failed')).toBeDefined()
    expect(m.app.find('details')).toHaveLength(0)
    expect(m.app.text()).not.toContain(m.i18n.t('approvals.panel.rawInput'))
    expect(m.one('approval-preview-raw-input')).toBeUndefined()

    // Positive control: the read that succeeds does show exactly one initially closed disclosure.
    await m.click('thread-action-input-retry')
    await m.settle()
    expect(m.app.find('details')).toHaveLength(1)
    expect(m.one('approval-preview-raw')?.props.open).toBeUndefined()
    m.app.unmount()
  })
})

describe('US-006 AC-6: an explicit retry', () => {
  test('retrying reads the same action again and renders its detail', async () => {
    const lookup = jest.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(detailFor('a1'))
    const m = setup({ actions: [action], approvals: [] }, { get: lookup })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()
    expect(m.one('thread-action-input-retry')).toBeDefined()

    await m.click('thread-action-input-retry')
    await m.settle()

    expect(lookup.mock.calls).toEqual([['a1'], ['a1']])
    expect(m.one('thread-action-input-failed')).toBeUndefined()
    expect(previewIds(m.app)).toEqual(['a1'])
    m.app.unmount()
  })
})

describe('US-006 AC-7: mismatched and late answers are discarded', () => {
  test('collapsing discards an answer that was still in flight', async () => {
    const first = deferred<ApprovalRequestDetail>()
    const lookup = jest.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(new Promise<ApprovalRequestDetail>(() => undefined))
    const m = setup({ actions: [action], approvals: [] }, { get: lookup })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()
    await m.click('thread-action-review-input')
    await m.settle()
    expect(m.one('thread-action-input')).toBeUndefined()

    first.resolve(detailFor('a1'))
    await m.settle()
    expect(m.one('thread-action-input')).toBeUndefined()
    expect(previewIds(m.app)).toEqual([])

    // Re-expanding starts a fresh read and does not resurrect the answer it never kept.
    await m.click('thread-action-review-input')
    await m.settle()
    expect(m.one('thread-action-input-loading')).toBeDefined()
    expect(previewIds(m.app)).toEqual([])
    expect(lookup).toHaveBeenCalledTimes(2)
    m.app.unmount()
  })

  test('a mismatched id is never displayed as this action input', async () => {
    const lookup = jest.fn(async () => detailFor('someone-else'))
    const m = setup({ actions: [action], approvals: [] }, { get: lookup })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()

    expect(previewIds(m.app)).toEqual([])
    expect(m.one('thread-action-input-failed')).toBeDefined()
    expect(m.app.find('details')).toHaveLength(0)
    m.app.unmount()
  })

  test('navigating away discards the answer of the request it came from', async () => {
    const pending = deferred<ApprovalRequestDetail>()
    const lookup = jest.fn()
      .mockReturnValueOnce(pending.promise)
    const m = setup({ actions: [action, secondAction], approvals: [] }, { get: lookup })
    await m.settle()

    await m.click('thread-action-review-input', 0)
    await m.settle()
    await m.click('review-next')
    await m.settle()

    pending.resolve(detailFor('a1'))
    await m.settle()

    // The previous request's inspection is gone and its late answer opened nothing.
    expect(previewIds(m.app)).toEqual([])
    expect(m.one('thread-action-input')).toBeUndefined()
    m.app.unmount()
  })

  test('replacing the action discards the old request state and its late answer', async () => {
    const pending = deferred<ApprovalRequestDetail>()
    const lookup = jest.fn()
      .mockReturnValueOnce(pending.promise)
    const m = setup({ actions: [action], approvals: [] }, { get: lookup })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()

    m.app.setProps({ actions: [thirdAction] })
    await m.settle()

    pending.resolve(detailFor('a1'))
    await m.settle()

    expect(previewIds(m.app)).toEqual([])
    expect(m.one('thread-action-input')).toBeUndefined()
    expect(m.text('thread-action-preview')).toBe('Edit CHANGELOG')
    m.app.unmount()
  })

  test('unmounting discards an in-flight answer instead of opening it', async () => {
    const pending = deferred<ApprovalRequestDetail>()
    const lookup = jest.fn()
      .mockReturnValueOnce(pending.promise)
    const m = setup({ actions: [action], approvals: [] }, { get: lookup })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()
    m.app.unmount()

    // A late answer must not throw, warn or touch a disposed card.
    pending.resolve(detailFor('a1'))
    await m.settle()
    expect(m.app.find('[data-testid="shared-preview"]')).toHaveLength(0)
  })
})

describe('US-006 AC-8: inspection never decides', () => {
  test('inspecting a batch through item navigation sends no decision', async () => {
    const m = setup({ actions: [action, secondAction], approvals: [] })
    await m.settle()

    await m.click('thread-action-review-input', 0)
    await m.settle()
    await m.click('review-next')
    await m.settle()
    await m.click('thread-action-review-input', 1)
    await m.settle()
    await m.click('review-prev')
    await m.settle()

    expect(m.lookup.mock.calls).toEqual([['a1'], ['a2']])
    expect(m.submit).not.toHaveBeenCalled()
    expect(m.decide).not.toHaveBeenCalled()
    m.app.unmount()
  })
})

describe('US-006 AC-9: bulk confirmation stays inspectable', () => {
  test('each eligible card in the confirmation reveals its own read-only detail', async () => {
    const m = setup({ actions: [action, secondAction], approvals: [] })
    await m.settle()

    await m.click('review-all')
    await m.settle()
    // A preview-only card keeps its decisions out of the confirmation.
    expect(m.one('thread-action-approve')).toBeUndefined()

    await m.click('thread-action-review-input', 0)
    await m.settle()
    await m.click('thread-action-review-input', 1)
    await m.settle()

    expect(m.lookup.mock.calls).toEqual([['a1'], ['a2']])
    expect(previewIds(m.app)).toEqual(['a1', 'a2'])
    expect(m.submit).not.toHaveBeenCalled()
    expect(m.decide).not.toHaveBeenCalled()
    m.app.unmount()
  })
})

describe('US-006 AC-10: a new eligible action invalidates the confirmation', () => {
  test('an arrival before submission disables the confirmation and sends zero decisions', async () => {
    const m = setup({ actions: [action, secondAction], approvals: [] })
    await m.settle()

    // The reviewer has the first request's input open when the new arrival lands.
    await m.click('thread-action-review-input', 0)
    await m.settle()
    await m.click('review-all')
    await m.settle()

    m.app.setProps({ actions: [action, secondAction, thirdAction] })
    await m.settle()

    expect(m.one('review-confirm')?.props.disabled).toBe(true)
    await m.click('review-confirm')
    expect(m.submit).not.toHaveBeenCalled()
    expect(m.decide).not.toHaveBeenCalled()
    expect(previewIds(m.app)).toEqual(['a1'])
    m.app.unmount()
  })
})

describe('US-006 AC-11: the frozen ids are sent once each', () => {
  test('an arrival during a successful submission is not decided and is offered by the next batch', async () => {
    const m = setup({ actions: [action, secondAction], approvals: [] })
    await m.settle()

    m.submit.mockImplementationOnce(async () => {
      m.app.setProps({ actions: [action, secondAction, thirdAction, fourthAction] })
      await nextTick()
      return undefined
    })

    await m.click('review-all')
    await m.settle()
    await m.click('thread-action-review-input', 0)
    await m.settle()
    await m.click('review-confirm')
    await m.settle()

    // Only the frozen ids went, once each: the arrivals during the submission were not decided.
    expect(m.submit.mock.calls).toEqual([['a1', 'approve'], ['a2', 'approve']])

    // The next batch offers them, once each.
    await m.click('review-all')
    await m.click('review-confirm')
    expect(m.submit.mock.calls).toEqual([['a1', 'approve'], ['a2', 'approve'], ['a4', 'approve'], ['a5', 'approve']])
    m.app.unmount()
  })
})

describe('US-006 AC-12: inspection is independent of decision authority', () => {
  test('an expired action reads its input and keeps its expired restriction', async () => {
    const m = setup({ actions: [{ ...action, expiresAt: '2020-01-01T00:00:00Z' }], approvals: [] })
    await m.settle()

    await m.click('thread-action-review-input', 0)
    await m.settle()

    expect(previewIds(m.app)).toEqual(['a1'])
    expect(m.one('thread-action-approve')?.props.disabled).toBe(true)
    expect(m.one('thread-action-reject')?.props.disabled).toBe(true)
    expect(m.text('thread-action-preview')).toBe('Edit README')
    expect(m.app.text()).toContain(m.i18n.t('threadReview.expired'))
    m.app.unmount()
  })

  test('an action this viewer may not decide reads its input and offers no decision', async () => {
    const m = setup({ actions: [action], approvals: [], isCreator: false })
    await m.settle()

    await m.click('thread-action-review-input', 0)
    await m.settle()

    expect(previewIds(m.app)).toEqual(['a1'])
    expect(m.one('thread-action-approve')).toBeUndefined()
    expect(m.one('thread-action-reject')).toBeUndefined()
    expect(m.one('thread-action-awaiting')).toBeDefined()
    m.app.unmount()
  })
})

describe('US-006 AC-13: a failed decision is still retryable', () => {
  test('a refused decision keeps both the input and the existing decision controls usable', async () => {
    const m = setup({ actions: [action], approvals: [] })
    await m.settle()

    m.submit.mockRejectedValueOnce(new Error('refused'))
    await m.click('thread-action-review-input', 0)
    await m.settle()

    await m.click('thread-action-approve')
    await m.settle()
    expect(m.submit).toHaveBeenCalledTimes(1)
    expect(m.one('thread-action-approve')?.props.disabled).toBe(false)
    expect(previewIds(m.app)).toEqual(['a1'])
    expect(m.text('thread-action-preview')).toBe('Edit README')

    await m.click('thread-action-approve')
    await m.settle()
    expect(m.submit.mock.calls).toEqual([['a1', 'approve'], ['a1', 'approve']])
    m.app.unmount()
  })
})

/**
 * US-006 AC-14's layout is measured in a real browser: `tests/e2e/thread-review-input-containment.e2e.spec.ts`
 * › "an expanded long description and raw input stay inside 390, 768 and 1440 CSS pixels" renders the shared
 * preview in the card's own class lists, lays it out in chromium with the app's built CSS, and asserts the
 * rendered boxes at each width. This file renders through the harness's node renderer, which has no layout
 * engine, so what it pins instead is the class contract that measurement depends on — a fast guard that fails
 * when the narrowing or wrapping the browser measurement relies on is removed.
 */
describe('US-006 AC-14 (class-contract guard; the layout itself is measured in the e2e)', () => {
  test.each([390, 768, 1440])('the expanded detail keeps its containment classes at %ipx', async (width) => {
    const m = setup({ actions: [action], approvals: [] }, { preview: realPreview() })
    await m.settle()

    await m.click('thread-action-review-input')
    await m.settle()

    const classes = (id: string): string => String(m.one(id)?.props.class ?? '')
    const descriptions = m.app.find('div')
      .filter((node: FakeNode) => String(node.props.class ?? '').includes('markdown-body'))

    expect({
      width,
      // The card and the region it adds may shrink inside the review's column instead of growing it.
      cardNarrows: classes('thread-action').includes('min-w-0'),
      regionNarrows: classes('thread-action-input').includes('min-w-0'),
      regionWraps: classes('thread-action-input').includes('[overflow-wrap:anywhere]'),
      // The raw block scrolls within the card rather than widening it.
      rawNarrows: classes('approval-preview-raw').includes('min-w-0'),
      rawCapsWidth: classes('approval-preview-raw-input').includes('max-w-full'),
      rawScrolls: classes('approval-preview-raw-input').includes('overflow-auto'),
      rawBreaksTokens: classes('approval-preview-raw-input').includes('break-all'),
      // The long description renders inside a wrapper that may break mid-token.
      descriptions: descriptions.length > 0
        && descriptions.every((node: FakeNode) => String(node.props.class).includes('[overflow-wrap:anywhere]')),
    }).toEqual({
      width,
      cardNarrows: true,
      regionNarrows: true,
      regionWraps: true,
      rawNarrows: true,
      rawCapsWidth: true,
      rawScrolls: true,
      rawBreaksTokens: true,
      descriptions: true,
    })

    m.app.unmount()
  })
})

describe('US-006 AC-15: accessible controls in both locales', () => {
  const locales = [
    { name: 'en', i18n: enI18n() },
    { name: 'zh', i18n: localeI18n(zhJson as unknown as Tree) },
  ]

  test.each(locales)('$name names the Review input and retry controls and reports their state', async ({ i18n }) => {
    const lookup = jest.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(detailFor('a1'))
    const m = setup({ actions: [action], approvals: [] }, { get: lookup, i18n: () => i18n })
    await m.settle()

    const control = m.one('thread-action-review-input')
    expect(control).toBeDefined()
    expect(m.app.textOf(control as FakeNode)).toBe(i18n.t('fleet.threads.action.reviewInput'))
    expect(control?.props['aria-expanded']).toBe(false)

    await m.click('thread-action-review-input')
    await m.settle()

    const region = m.one('thread-action-input')
    expect(control?.props['aria-expanded']).toBe(true)
    expect(control?.props['aria-controls']).toBe(region?.props.id)
    expect(region?.props['aria-label']).toBe(i18n.t('fleet.threads.action.inputRegion'))

    // The failure is announced, and its retry is a named control in the same locale.
    const alert = m.one('thread-action-input-failed')
    expect(alert?.props.role).toBe('alert')
    expect(m.app.textOf(alert as FakeNode)).toBe(i18n.t('fleet.threads.action.inputFailed'))
    const retry = m.one('thread-action-input-retry')
    expect(m.app.textOf(retry as FakeNode)).toBe(i18n.t('common.retry'))

    await m.click('thread-action-input-retry')
    await m.settle()
    expect(m.one('shared-preview')).toBeDefined()
    m.app.unmount()
  })
})
