import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h, ref } from 'vue'
import * as Vue from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { fakeAsyncData, projectPermissionsStub, resetAsyncCalls } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import type { ApprovalRequestDetail, ApprovalRequestSummary } from '../../lib/approval-requests'
import type { FleetJobDto, FleetPrRulingDto } from '../../lib/fleet-types'

/**
 * web-ux-p2-fixes US-007 (findings 01-02, 01-04, 02-02, 04-06, 04-07, 07-04):
 * - ThreadComposer: Shift+Enter keeps the caret where the newline was inserted; the prompt
 *   suggestion listbox is named and linked to the textarea, and Escape unlinks it.
 * - ApprovalRequestInbox / ApprovalRequestPanel: a comment draft survives collapse and is kept
 *   per request, cleared once the request settles.
 * - FleetJobOpenItems / FleetJobRulingForm: a typed ruling reason survives a background reload,
 *   and an applied item keeps the typed draft visible as read-only text.
 * - Ticket page / TicketHeader: Escape cancels the ticket edit only from inside an editor, and
 *   Enter during IME composition does not save.
 */

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ThreadComposer — AC-1 … AC-4
// ─────────────────────────────────────────────────────────────────────────────

/** A Textarea stub whose `$el` answers `setSelectionRange`, as a real textarea does. */
function textareaWithSelection(setSelectionRange: jest.Mock) {
  return defineComponent({
    name: 'StubSelectionTextarea',
    inheritAttrs: false,
    setup(_props: unknown, { attrs, expose }) {
      expose({ $el: { setSelectionRange } })
      return () => h('x-stub-stub', { ...(attrs as Record<string, unknown>), 'data-stub': 'textarea' })
    },
  })
}

const mcpCatalog = {
  docs: {
    at: '2026-12-08T09:00:00.000Z',
    resources: [{ uri: 'docs://guide/intro', name: 'Intro' }],
    prompts: [
      { name: 'review', arguments: [{ name: 'path', required: true }], description: 'Review a file' },
      { name: 'revise', arguments: [], description: 'Revise a file' },
    ],
  },
}

function mountComposer(options: { setSelectionRange?: jest.Mock; extraProps?: Record<string, unknown> } = {}) {
  const send = jest.fn(async (_text: string, _imageIds: string[]) => ({ ok: true }))
  const components: Record<string, unknown> = { ...uiStubs }
  if (options.setSelectionRange) components.Textarea = textareaWithSelection(options.setSelectionRange)
  const app = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadComposer.vue'), {
    props: {
      composerState: { canSend: true, reason: null },
      send,
      showStop: false,
      uploadPath: '/projects/web/thread-images',
      canUploadImages: false,
      ...(options.extraProps ?? {}),
    },
    components,
    globals: {
      useI18n: () => enI18n(),
      useAppToast: () => toastRecorder(),
    },
  })
  const textarea = (): FakeNode | undefined => app.one('[data-stub="textarea"]')
  const type = (value: string): void => {
    const node = textarea()
    const update = node?.props['onUpdate:modelValue'] as ((next: string) => void) | undefined
    if (typeof update !== 'function') throw new Error('composer textarea takes no update:modelValue')
    update(value)
  }
  const keydown = (event: Record<string, unknown>): void => {
    const handler = textarea()?.props.onKeydown as ((e: Record<string, unknown>) => void) | undefined
    if (typeof handler !== 'function') throw new Error('composer textarea takes no keydown')
    handler({ preventDefault: () => undefined, ...event })
  }
  return { app, send, textarea, type, keydown }
}

describe('US-007 AC-1, AC-2: Shift+Enter restores the caret after the inserted newline', () => {
  test('AC-1: inserts a newline at the caret without sending and restores the caret from (1, 1)', async () => {
    const setSelectionRange = jest.fn()
    const m = mountComposer({ setSelectionRange })
    m.type('abcd')
    await settle()

    m.keydown({ key: 'Enter', shiftKey: true, target: { selectionStart: 1, selectionEnd: 1 } })
    await settle()

    expect(m.textarea()?.props['model-value']).toBe('a\nbcd')
    expect(m.send).not.toHaveBeenCalled()
    expect(setSelectionRange).toHaveBeenCalledWith(2, 2)
    m.app.unmount()
  })

  test('AC-2: replaces the selected range (1, 3) of abcd with a newline and restores the caret there', async () => {
    const setSelectionRange = jest.fn()
    const m = mountComposer({ setSelectionRange })
    m.type('abcd')
    await settle()

    m.keydown({ key: 'Enter', shiftKey: true, target: { selectionStart: 1, selectionEnd: 3 } })
    await settle()

    expect(m.textarea()?.props['model-value']).toBe('a\nd')
    expect(setSelectionRange).toHaveBeenCalledWith(2, 2)
    m.app.unmount()
  })
})

describe('US-007 AC-3, AC-4: the suggestion listbox is named, linked and unlinked', () => {
  test('AC-3: the open listbox is a named listbox and the textarea controls it', async () => {
    const m = mountComposer({ extraProps: { mcpCatalog } })
    m.type('/')
    await settle()

    const listbox = m.app.one('[data-testid="thread-composer-mcp-listbox"]')
    expect(listbox).toBeDefined()
    expect(listbox?.props.role).toBe('listbox')
    expect(typeof listbox?.props.id).toBe('string')
    expect(String(listbox?.props.id)).not.toBe('')
    expect(listbox?.props['aria-label']).toBe('Prompt suggestions')
    expect(m.textarea()?.props['aria-controls']).toBe(listbox?.props.id)
    m.app.unmount()
  })

  test('AC-4: Escape closes the listbox and drops aria-controls and aria-activedescendant', async () => {
    const m = mountComposer({ extraProps: { mcpCatalog } })
    m.type('/rev')
    await settle()
    expect(m.app.find('[data-testid="thread-composer-mcp-listbox"]')).toHaveLength(1)
    expect(m.textarea()?.props['aria-controls']).toBeDefined()
    expect(m.textarea()?.props['aria-activedescendant']).toBeDefined()

    m.keydown({ key: 'Escape', target: { selectionStart: 4, selectionEnd: 4 } })
    await settle()

    expect(m.app.find('[data-testid="thread-composer-mcp-listbox"]')).toHaveLength(0)
    expect(m.textarea()?.props['aria-controls']).toBeUndefined()
    expect(m.textarea()?.props['aria-activedescendant']).toBeUndefined()
    m.app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ApprovalRequestInbox + ApprovalRequestPanel — AC-5 … AC-7
// ─────────────────────────────────────────────────────────────────────────────

const NOW = new Date('2026-11-01T00:00:00.000Z')

const requestRow = (id: string, over: Partial<ApprovalRequestSummary> = {}): ApprovalRequestSummary => ({
  id,
  permissionKey: 'label.create',
  projectId: 'p1',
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
  expiresAt: '2026-11-01T00:10:00.000Z',
  decidedAt: null,
  settledAt: null,
  createdAt: '2026-10-31T23:59:00.000Z',
  ...over,
})

const requestDetail = (summary: ApprovalRequestSummary): ApprovalRequestDetail => ({
  ...summary,
  input: { label: 'new' },
  result: null,
  details: null,
  decisions: [],
})

const pageOf = (records: readonly ApprovalRequestSummary[]) => ({
  total: records.length,
  current: 1,
  size: 100,
  hasNext: false,
  hasPrev: false,
  records,
})

const inertPreview = defineComponent({
  name: 'StubApprovalInputPreview',
  setup: () => () => h('x-stub-stub', { 'data-stub': 'approval-input-preview' }),
})

function mountInbox(rows: readonly ApprovalRequestSummary[], post?: jest.Mock) {
  const details = new Map(rows.map((row) => [row.id, requestDetail(row)]))
  const get = jest.fn(async (path: string) => {
    if (path === '/approvals') return pageOf(rows)
    const id = path.replace('/approvals/', '')
    const detail = details.get(id)
    if (detail === undefined) throw new apiModule.ApiError(404, 'not found')
    return detail
  })
  const postMock = post ?? jest.fn(async () => requestDetail(rows[0]))
  const api = { get, post: postMock }
  const toast = toastRecorder()
  const replace = jest.fn()
  const i18n = enI18n()
  let pollTask: () => Promise<void> = async () => undefined
  const alias = {
    '~/composables/useApi': apiModule,
    '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: ref(NOW) }) },
    '~/lib/markdown': {
      renderMarkdownWithoutImages: (markdown: string) => `<p>${markdown}</p>`,
      renderMarkdownOrEscape: (markdown: string) => markdown,
      sanitizeHtmlFragment: (html: string) => html,
    },
  }
  const Panel = loadSfc(webFile('components', 'approvals', 'ApprovalRequestPanel.vue'), { useI18n: () => i18n }, alias)
  const app = mountSfc(webFile('components', 'approvals', 'ApprovalRequestInbox.vue'), {
    components: {
      ...uiStubs,
      ApprovalsApprovalRequestPanel: Panel,
      ApprovalsApprovalInputPreview: inertPreview,
      ApprovalsApprovalRequestBashPanel: inertPreview,
      ApprovalsApprovalRequestBudgetPanel: inertPreview,
      ApprovalsApprovalRequestOutcome: inertPreview,
    },
    alias,
    props: { base: { kind: 'project', slug: 'sandbox', projectId: 'p1' } },
    globals: {
      useI18n: () => i18n,
      useAuth: () => ({ user: ref({ id: 'u2' }) }),
      useAppToast: () => toast,
      useApi: () => ({ $api: api }),
      useRoute: () => ({ query: {} }),
      useRouter: () => ({ replace }),
      useVisiblePolling: (task: () => Promise<void>) => {
        pollTask = task
        return { start: () => undefined, stop: () => undefined, runNow: async () => { await pollTask() }, isActive: () => true }
      },
      useProjectEvents: () => undefined,
    },
  })
  const rowToggle = (id: string): FakeNode => {
    const row = app.one(`[data-testid="approval-request-row-${id}"]`)
    if (row === undefined) throw new Error(`missing row ${id}`)
    const toggle = app.one('[data-testid="approval-request-toggle"]', row)
    if (toggle === undefined) throw new Error(`missing toggle for ${id}`)
    return toggle
  }
  const toggle = async (id: string): Promise<void> => {
    const click = rowToggle(id).props.onClick as (() => void) | undefined
    if (typeof click !== 'function') throw new Error(`missing click handler for ${id}`)
    click()
    await settle()
  }
  const comment = (): FakeNode | undefined => app.one('[data-testid="approval-request-comment"]')
  const typeComment = async (value: string): Promise<void> => {
    const field = comment()
    const update = field?.props['onUpdate:modelValue'] as ((next: string) => void) | undefined
    if (typeof update !== 'function') throw new Error('the comment textarea takes no update:modelValue')
    update(value)
    await settle()
  }
  return { app, get, post: postMock, toggle, comment, typeComment }
}

describe('US-007 AC-5 … AC-7: inbox comment drafts are kept per request', () => {
  test('AC-5: a comment typed on request A survives collapsing and reopening A', async () => {
    const m = mountInbox([requestRow('r1'), requestRow('r2')])
    await settle()

    await m.toggle('r1')
    await m.typeComment('note for A')
    expect(m.comment()?.props.modelValue).toBe('note for A')

    await m.toggle('r1')
    expect(m.comment()).toBeUndefined()
    await m.toggle('r1')

    expect(m.comment()?.props.modelValue).toBe('note for A')
    m.app.unmount()
  })

  test('AC-6: the comment kept for request A is not shown on request B', async () => {
    const m = mountInbox([requestRow('r1'), requestRow('r2')])
    await settle()

    await m.toggle('r1')
    await m.typeComment('note for A')
    await m.toggle('r1')
    await m.toggle('r1')
    expect(m.comment()?.props.modelValue).toBe('note for A')

    await m.toggle('r2')
    expect(m.comment()?.props.modelValue).toBe('')
    m.app.unmount()
  })

  test('AC-7: the comment kept for request A is cleared after A settles', async () => {
    const m = mountInbox([requestRow('r1')], jest.fn(async () => requestDetail(requestRow('r1', { status: 'approved' }))))
    await settle()

    await m.toggle('r1')
    await m.typeComment('note for A')
    // Kept while A is only collapsed, so the clear below is the settlement and not the collapse.
    await m.toggle('r1')
    await m.toggle('r1')
    expect(m.comment()?.props.modelValue).toBe('note for A')

    const form = m.app.one('form')
    if (form === undefined) throw new Error('the decide form was not rendered')
    ;(form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: () => undefined })
    await settle()
    expect(m.post).toHaveBeenCalledTimes(1)

    await m.toggle('r1')
    await m.toggle('r1')

    expect(m.comment()?.props.modelValue).toBe('')
    m.app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// FleetJobOpenItems + FleetJobRulingForm — AC-8, AC-9
// ─────────────────────────────────────────────────────────────────────────────

const job = {
  id: 'j1',
  command: 'RUN',
  repoId: 'r1',
  maxCostUsd: '5.0000',
  resultPrUrl: 'https://github.com/org/repo/pull/12',
  workflow: {
    outcome: 'draft',
    openItems: [
      { id: 'D-1', kind: 'decision', issue: 'first', file: 'src/a.ts', line: 7 },
      { id: 'B3', kind: 'finding', issue: 'second', file: 'src/b.ts', line: 20 },
    ],
  },
} as FleetJobDto

const rulingRow = (over: Partial<FleetPrRulingDto> = {}): FleetPrRulingDto => ({
  id: 'r1',
  itemId: 'D-1',
  disposition: 'waived',
  text: 'waive: out of scope',
  actorType: 'AGENT',
  actorId: 'agent-1',
  state: 'pending',
  skipReason: null,
  createdAt: '2026-11-04T02:00:00Z',
  ...over,
} as FleetPrRulingDto)

function mountOpenItems(rows: readonly FleetPrRulingDto[] = []) {
  const list = jest.fn(async () => rows)
  const create = jest.fn(async () => rulingRow())
  const app = mountSfc(webFile('components/fleet/FleetJobOpenItems.vue'), {
    props: { slug: 'koda', job },
    components: {
      ...uiStubs,
      Select: uiStubs.Input,
      SelectTrigger: uiStubs.Input,
      SelectValue: uiStubs.Input,
      SelectContent: uiStubs.Input,
      SelectItem: uiStubs.Input,
    },
    alias: {
      '~/composables/useApi': apiModule,
      '~/composables/useFleetRulings': { useFleetRulings: () => ({ list, create }) },
    },
    globals: {
      useI18n: () => enI18n(),
      useAppToast: () => toastRecorder(),
      useProjectPermissions: () => projectPermissionsStub(['fleet.job.rule', 'fleet.job.dispatch']),
      useFleetJobs: () => ({ dispatch: jest.fn(async () => ({ job: { id: 'fix1' } })) }),
      navigateTo: jest.fn(async () => undefined),
    },
  })
  const byTestId = (id: string): FakeNode => {
    const node = app.one(`[data-testid="${id}"]`)
    if (node === undefined) throw new Error(`missing ${id}`)
    return node
  }
  const typeReason = async (itemId: string, reason: string): Promise<void> => {
    const field = byTestId(`ruling-reason-${itemId}`)
    const update = field.props['onUpdate:modelValue'] as ((next: string) => void) | undefined
    if (typeof update !== 'function') throw new Error(`ruling reason field takes no update:modelValue`)
    update(reason)
    await settle()
  }
  return { app, list, create, byTestId, typeReason }
}

describe('US-007 AC-8, AC-9: ruling drafts survive reload and stay readable when applied', () => {
  test('AC-8: a typed ruling reason for item A survives a background reload returning unchanged items', async () => {
    const m = mountOpenItems()
    await settle()

    await m.typeReason('D-1', 'waive: checked manually')
    expect(m.byTestId('ruling-reason-D-1').props.modelValue).toBe('waive: checked manually')

    m.app.setProps({ job: { ...job } })
    await settle()

    expect(m.list).toHaveBeenCalledTimes(2)
    expect(m.byTestId('ruling-form-D-1')).toBeDefined()
    expect(m.byTestId('ruling-reason-D-1').props.modelValue).toBe('waive: checked manually')
    m.app.unmount()
  })

  test('AC-9: an applied item with a typed reason shows it as text and disables submit; one without a draft renders no form', async () => {
    const m = mountOpenItems()
    await settle()

    await m.typeReason('D-1', 'waive: checked manually')
    m.list.mockResolvedValue([
      rulingRow({ id: 'r-d1', itemId: 'D-1', state: 'applied' }),
      rulingRow({ id: 'r-b3', itemId: 'B3', state: 'applied' }),
    ])
    m.app.setProps({ job: { ...job } })
    await settle()

    const form = m.byTestId('ruling-form-D-1')
    const reasonText = m.app.one('[data-testid="ruling-settled-reason"]', form)
    expect(reasonText).toBeDefined()
    expect(m.app.textOf(reasonText as FakeNode)).toBe('waive: checked manually')
    const submit = m.app.one('[data-stub="button"]', form)
    expect(submit).toBeDefined()
    expect(submit?.props.disabled).toBeTruthy()
    // An applied item with no typed reason keeps rendering no form.
    expect(m.app.one('[data-testid="ruling-form-B3"]')).toBeUndefined()
    m.app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Ticket page Escape scoping (AC-10, AC-11) and TicketHeader IME Enter (AC-12, AC-13)
// ─────────────────────────────────────────────────────────────────────────────

const TICKET = {
  id: 't1',
  ref: 'WEB-1',
  title: 'Fix login',
  description: 'The login form 500s',
  type: 'BUG',
  priority: 'HIGH',
  status: 'CREATED',
  createdAt: '2026-10-01T00:00:00.000Z',
  assignee: null,
  labels: [],
  links: [],
  allowedActions: [],
}

/** A MarkdownEditor stub: a plain textarea that forwards the attrs its caller passed. */
const MarkdownEditorStub = defineComponent({
  name: 'StubMarkdownEditor',
  props: { modelValue: { type: String, default: '' } },
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () => h('textarea', {
      ...attrs,
      'data-stub': 'markdown-editor',
      value: props.modelValue,
      onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
    })
  },
})

const inertComponent = (name: string) => defineComponent({
  name,
  setup: () => () => h('x-stub-stub', { 'data-stub': name }),
})

/** A DOM-like event target for the fake tree: `closest` walks the rendered parents. */
function eventTargetAt(node: FakeNode): Record<string, unknown> {
  return {
    tagName: node.tag.toUpperCase(),
    closest: (selector: string): FakeNode | null => {
      if (selector !== '[data-ticket-editor]') return null
      let current: FakeNode | null = node
      while (current !== null) {
        if (current.props['data-ticket-editor'] !== undefined) return current
        current = current.parent
      }
      return null
    },
  }
}

function mountTicketPage() {
  const g = globalThis as Record<string, unknown>
  const get = jest.fn(async (path: string) => {
    if (path === '/me/permissions') return { scope: 'project', projectSlug: 'web', keys: ['ticket.update', 'comment.create'] }
    const routes: Record<string, unknown> = {
      '/projects/web/tickets/WEB-1': TICKET,
      '/projects/web/tickets/WEB-1/links': [],
      '/projects/web/tickets/WEB-1/comments': [{ id: 'c1', body: 'Existing note', type: 'GENERAL', createdAt: '2026-10-02T00:00:00.000Z', authorUserId: 'u1' }],
      '/projects/web/tickets/WEB-1/history': [],
      '/projects/web/tickets/WEB-1/watchers': { watching: false, count: 1 },
      '/projects/web/tickets/WEB-1/fleet-jobs': [],
      '/projects/web/threads': { items: [], threadsEnabled: true },
      '/projects/web/labels': [],
      '/projects/web/fleet/repos': { records: [] },
      '/projects/web/members': { items: [], members: [] },
    }
    if (path in routes) return routes[path]
    return {}
  })
  const patch = jest.fn(async () => ({}))
  const $api = { get, post: jest.fn(async () => ({})), put: jest.fn(async () => ({})), patch, delete: jest.fn(async () => ({})) }
  const listeners: Array<(event: Record<string, unknown>) => void> = []
  g.window = {
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
      if (type === 'keydown') listeners.push(listener)
    },
    removeEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
      if (type !== 'keydown') return
      const at = listeners.indexOf(listener)
      if (at >= 0) listeners.splice(at, 1)
    },
  }
  const app = mountSfc(webFile('pages', '[project]', 'tickets', '[ref].vue'), {
    components: {
      ...uiStubs,
      NotFoundState: inertComponent('NotFoundState'),
      MarkdownEditor: MarkdownEditorStub,
      Select: uiStubs.Button,
      SelectTrigger: uiStubs.Button,
      SelectValue: uiStubs.Button,
      SelectContent: uiStubs.Button,
      SelectItem: uiStubs.Button,
    },
    alias: {
      '~/components/TicketProperties.vue': { __esModule: true, default: inertComponent('StubTicketProperties') },
      '~/components/TicketFleetRuns.vue': { __esModule: true, default: inertComponent('StubTicketFleetRuns') },
      '~/components/MarkdownEditor.vue': { __esModule: true, default: MarkdownEditorStub },
      '~/lib/markdown': {
        renderMarkdownOrEscape: (markdown: string) => markdown,
        renderMarkdownWithoutImages: (markdown: string) => markdown,
        sanitizeHtmlFragment: (html: string) => html,
      },
    },
    globals: {
      useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useAppToast: () => toastRecorder(),
      useApi: () => ({ $api }),
      useAsyncData: fakeAsyncData,
      useNuxtData: () => ({ data: ref(null) }),
      useProjectEvents: () => undefined,
      useProjectPermissions: () => projectPermissionsStub(['ticket.update', 'comment.create']),
      useRoute: () => ({ params: { project: 'web', ref: 'WEB-1' } }),
      useHead: () => undefined,
      useProjectMemberNames: () => ({ members: ref([]), load: async () => undefined, nameOf: () => null }),
      useConfirm: () => ({ confirm: async () => true, settle: () => undefined, current: ref(null) }),
      navigateTo: jest.fn(async () => undefined),
    },
  })
  const press = (key: string, target?: Record<string, unknown>): void => {
    for (const listener of listeners) {
      listener({ key, target: target ?? { tagName: 'BODY' }, preventDefault: () => undefined })
    }
  }
  const editor = (label: string): FakeNode | undefined =>
    app.find('[data-stub="markdown-editor"]').find(node => node.props['aria-label'] === label)
  return { app, get, patch, press, editor }
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).window
  resetAsyncCalls()
})

describe('US-007 AC-10, AC-11: Escape cancels the ticket edit only from inside a ticket editor', () => {
  test('AC-10: an Escape keydown from outside any data-ticket-editor element (the comment composer) keeps the title editor open', async () => {
    const page = mountTicketPage()
    await settle()

    page.press('E')
    await settle()
    expect(page.app.one('[data-testid="ticket-title-input"]')).toBeDefined()

    const commentEditor = page.editor('Comment')
    expect(commentEditor).toBeDefined()
    expect((commentEditor as FakeNode).props['data-ticket-editor']).toBeUndefined()
    page.press('Escape', eventTargetAt(commentEditor as FakeNode))
    await settle()

    expect(page.app.one('[data-testid="ticket-title-input"]')).toBeDefined()
    page.app.unmount()
  })

  test('AC-11: an Escape keydown inside the data-ticket-editor title editor closes it', async () => {
    const page = mountTicketPage()
    await settle()

    page.press('E')
    await settle()
    const titleEditor = page.app.one('[data-testid="ticket-title-input"]')
    expect(titleEditor).toBeDefined()
    expect((titleEditor as FakeNode).props['data-ticket-editor']).toBeDefined()

    page.press('Escape', eventTargetAt(titleEditor as FakeNode))
    await settle()

    expect(page.app.one('[data-testid="ticket-title-input"]')).toBeUndefined()
    page.app.unmount()
  })
})

function mountHeader() {
  return mountSfc(webFile('components', 'TicketHeader.vue'), {
    props: { ticket: TICKET, editing: true, editTitle: 'Fix login', editPriority: 'HIGH', editType: 'BUG' },
    components: {
      ...uiStubs,
      Select: 'div',
      SelectTrigger: 'div',
      SelectValue: 'span',
      SelectContent: 'div',
      SelectItem: 'div',
    },
    globals: { useI18n: () => ({ ...enI18n(), locale: ref('en') }) },
  })
}

function titleEnter(app: Mounted, isComposing: boolean): { preventDefault: jest.Mock } {
  const input = app.one('[data-testid="ticket-title-input"]')
  const handler = input?.props.onKeydown as ((event: Record<string, unknown>) => void) | undefined
  if (typeof handler !== 'function') throw new Error('the title editor takes no keydown handler')
  const preventDefault = jest.fn()
  handler({ key: 'Enter', isComposing, preventDefault })
  return { preventDefault }
}

describe('US-007 AC-12, AC-13: Enter during IME composition does not save the title', () => {
  test('AC-12: Enter with isComposing true does not emit save', () => {
    const app = mountHeader()
    const { preventDefault } = titleEnter(app, true)
    expect(app.emitted('save')).toHaveLength(0)
    expect(preventDefault).not.toHaveBeenCalled()
    app.unmount()
  })

  test('AC-13: Enter with isComposing false emits save once', () => {
    const app = mountHeader()
    const { preventDefault } = titleEnter(app, false)
    expect(app.emitted('save')).toHaveLength(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    app.unmount()
  })
})
