import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref, computed, watch, nextTick } from 'vue'
import { loadSfc, loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { APPROVAL_LIST_DEADLINE_MS } from '../../composables/useApprovalInbox'
import zhJson from '../../i18n/locales/zh.json'
import type { ApprovalRequestDetail, ApprovalRequestSummary } from '../../lib/approval-requests'
import type { LiveApprovalRequestEvent, ProjectEventHandlers } from '../../lib/project-event-stream'

// mountSfc re-instantiates `~/…` imports; aliasing useApi keeps `instanceof ApiError` true inside the component.
const { ApiError } = apiModule

const inboxFile = webFile('components', 'approvals', 'ApprovalRequestInbox.vue')
/** The browser moment the countdown is rendered at: 2026-11-01T00:00:00Z. */
const NOW = new Date('2026-11-01T00:00:00.000Z')

const T = enI18n()

/**
 * US-004: the inbox renders the real `ApprovalInputPreview` through the real panel, so the ACs about a
 * batch (rows, counts, scope, context, tree) are asserted on the markup a reviewer actually sees.
 *
 * `~/lib/markdown` is stubbed: jest's CommonJS runtime cannot load `marked` (ESM-only), and this spec is
 * about what the inbox shows, not how Markdown is rendered — see `approval-input-preview.spec.ts`.
 */
const markdownStub = {
  renderMarkdownWithoutImages: (markdown: string) => `<p>${markdown}</p>`,
  sanitizeHtmlFragment: (html: string) => html,
}

/** The decoder as the components import it: a test can replace `decodeApprovalPreview` with a spy. */
const previewModule = loadSourceModule(webFile('lib', 'approval-preview.ts'))

/** An i18n stub over any locale tree, worded like `enI18n` but for zh (AC-15 compares both). */
function localeI18n(tree: Record<string, unknown>) {
  const lookup = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree)
  const t = (key: string, named: Record<string, unknown> = {}): string => {
    const value = lookup(key)
    if (typeof value !== 'string') return key
    return value.replace(/\{(\w+)\}/g, (match, name: string) => (name in named ? String(named[name]) : match))
  }
  return { t, te: (key: string) => lookup(key) !== undefined }
}

const row = (id: string, over: Partial<ApprovalRequestSummary> = {}): ApprovalRequestSummary => ({
  id,
  permissionKey: 'fleet.budget.override',
  projectId: 'p1',
  actorType: 'USER',
  actorId: 'u1',
  onBehalfOfType: null,
  onBehalfOfId: null,
  origin: 'fleet',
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

const detailOf = (summary: ApprovalRequestSummary): ApprovalRequestDetail => ({
  ...summary,
  input: null,
  result: null,
  details: null,
  decisions: [],
})

const pageOf = (records: ApprovalRequestSummary[], over: Record<string, unknown> = {}) => ({
  total: records.length,
  current: 1,
  size: 100,
  hasNext: false,
  hasPrev: false,
  records,
  ...over,
})

const liveEvent = (id: string): LiveApprovalRequestEvent =>
  ({ id, type: 'approval_request', projectId: 'p1', requestId: 'r1', status: 'pending', at: '2026-11-01T00:00:00.000Z' })

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

interface MountOptions {
  get: jest.Mock
  post?: jest.Mock
  base?: Record<string, unknown>
  query?: Record<string, string>
  /** A live route (reactive), for the tests that move `?id` while the page is open. */
  route?: { query: Record<string, unknown> }
  nameOf?: (userId: string) => string | null
  projectName?: (projectId: string) => string
  /** The locale every mounted component resolves through; defaults to the real English copy. */
  i18n?: { t: (key: string, named?: Record<string, unknown>) => string; te: (key: string) => boolean }
  /** Replace a module the mounted components import, e.g. the decoder a test spies on. */
  alias?: Record<string, unknown>
}

function mountInbox(options: MountOptions) {
  const api = { get: options.get, post: options.post ?? jest.fn() }
  const toast = toastRecorder()
  const replace = jest.fn()
  const start = jest.fn()
  const stop = jest.fn()
  let pollTask: () => Promise<void> = async () => undefined
  let live: ProjectEventHandlers | null = null
  const i18n = options.i18n ?? enI18n()
  const alias = {
    '~/composables/useApi': apiModule,
    // A fixed clock: the real countdown ticks with setInterval.
    '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: ref(NOW) }) },
    '~/lib/markdown': markdownStub,
    ...(options.alias ?? {}),
  }
  const Panel = loadSfc(webFile('components', 'approvals', 'ApprovalRequestPanel.vue'), { useI18n: () => i18n }, alias)
  const Preview = loadSfc(webFile('components', 'approvals', 'ApprovalInputPreview.vue'), { useI18n: () => i18n }, alias)
  const app = mountSfc(inboxFile, {
    // The names Nuxt auto-imports `components/approvals/*.vue` under: the inbox's template resolves its
    // panel through one, and the panel's its preview through the other, so a mismatch would leave them
    // as unresolved elements.
    components: {
      ...uiStubs,
      ApprovalsApprovalRequestPanel: Panel,
      ApprovalsApprovalInputPreview: Preview,
      ApprovalsApprovalRequestBashPanel: loadSfc(webFile('components', 'approvals', 'ApprovalRequestBashPanel.vue'), { useI18n: () => i18n }, alias),
      ApprovalsApprovalRequestBudgetPanel: loadSfc(webFile('components', 'approvals', 'ApprovalRequestBudgetPanel.vue'), { useI18n: () => i18n }, alias),
      ApprovalsApprovalRequestOutcome: loadSfc(webFile('components', 'approvals', 'ApprovalRequestOutcome.vue'), { useI18n: () => i18n }, alias),
    },
    alias,
    props: {
      base: options.base ?? { kind: 'project', slug: 'sandbox', projectId: 'p1' },
      nameOf: options.nameOf ?? ((id: string) => (id === 'u1' ? 'Ann' : null)),
      projectName: options.projectName ?? ((id: string) => (id === 'p1' ? 'sandbox' : id)),
    },
    globals: {
      ref, computed, watch, nextTick,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => i18n,
      useAuth: () => ({ user: ref({ id: 'u2' }) }),
      useAppToast: () => toast,
      useApi: () => ({ $api: api }),
      useRoute: () => options.route ?? ({ query: options.query ?? {} }),
      useRouter: () => ({ replace }),
      useVisiblePolling: (task: () => Promise<void>) => {
        pollTask = task
        return { start, stop, runNow: async () => { await task() }, isActive: () => true }
      },
      useProjectEvents: (_slug: string, handlers: ProjectEventHandlers) => { live = handlers },
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const byId = (id: string) => app.find(`[data-testid="${id}"]`)
  const rowEl = (id: string) => byId(`approval-request-row-${id}`)[0]
  const toggle = async (id: string) => {
    const button = app.find('[data-testid="approval-request-toggle"]', rowEl(id))[0]
    ;(button.props.onClick as () => void)()
    await settle()
  }
  return { app, api, toast, replace, start, stop, settle, byId, rowEl, toggle, poll: () => pollTask(), live: () => live }
}

/**
 * The first mount of the real inbox compiles it and every module it imports, which is slow on a loaded
 * machine (this suite runs beside the other packages' suites). The warm-up pays that cost in a hook with
 * its own budget, so the first test's 5 s budget never carries it.
 */
beforeAll(async () => {
  const warm = mountInbox({ get: jest.fn(async () => pageOf([])) })
  await warm.settle()
  warm.app.unmount()
}, 60_000)

describe('ApprovalRequestInbox — tabs and rows', () => {
  test('AC-3: the All tab requests one page of 20 and no status', async () => {
    const get = jest.fn(async () => pageOf([]))
    const m = mountInbox({ get, base: { kind: 'all' } })
    await m.settle()
    expect(get).toHaveBeenLastCalledWith('/approvals', { query: { status: 'pending', size: '100' } })
    ;(m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
    await m.settle()
    expect(get).toHaveBeenLastCalledWith('/approvals', { query: { size: '20' } })
    m.app.unmount()
  })

  test('AC-3 (edge): back on Pending, the project filter rides along', async () => {
    const get = jest.fn(async () => pageOf([]))
    const m = mountInbox({ get })
    await m.settle()
    expect(get).toHaveBeenLastCalledWith('/approvals', { query: { status: 'pending', projectId: 'p1', size: '100' } })
    ;(m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
    await m.settle()
    expect(get).toHaveBeenLastCalledWith('/approvals', { query: { projectId: 'p1', size: '20' } })
    m.app.unmount()
  })

  test('AC-4: a fleet.budget.override row shows the approvals.keys label', async () => {
    const get = jest.fn(async () => pageOf([row('r1')]))
    const m = mountInbox({ get })
    await m.settle()
    expect(m.app.textOf(m.rowEl('r1'))).toContain(T.t('approvals.keys.fleet_budget_override'))
    expect(m.app.textOf(m.rowEl('r1'))).not.toContain('fleet.budget.override')
    m.app.unmount()
  })

  test('AC-3: an unlabelled permission key is humanized with the raw key in its title', async () => {
    const get = jest.fn(async () => pageOf([row('r1', { permissionKey: 'fleet.flow.start' })]))
    const m = mountInbox({ get })
    await m.settle()
    const label = m.app.find('[title="fleet.flow.start"]', m.rowEl('r1'))[0]
    expect(label).toBeDefined()
    expect(m.app.textOf(label)).toBe('Fleet flow start')
    expect(label.props.title).toBe('fleet.flow.start')
    m.app.unmount()
  })

  test('AC-4 (edge): a key the locale does not know is humanized with raw-key tooltip', async () => {
    const get = jest.fn(async () => pageOf([row('r1', { permissionKey: 'brand.new.key' })]))
    const m = mountInbox({ get })
    await m.settle()
    const label = m.app.find('[title="brand.new.key"]', m.rowEl('r1'))[0]
    expect(label).toBeDefined()
    expect(m.app.textOf(label)).toBe('Brand new key')
    expect(label.props.title).toBe('brand.new.key')
    m.app.unmount()
  })

  test('a row shows the requester, the project and the countdown', async () => {
    const get = jest.fn(async () => pageOf([row('r1'), row('r2', { actorType: 'AGENT', actorId: 'a1' })]))
    const m = mountInbox({ get })
    await m.settle()
    expect(m.app.textOf(m.rowEl('r1'))).toContain('Ann')
    expect(m.app.textOf(m.rowEl('r1'))).toContain('sandbox')
    expect(m.app.textOf(m.byId('approval-request-countdown')[0])).toBe('10:00')
    // An agent requester has no name lookup: its id is what the row says.
    expect(m.app.textOf(m.rowEl('r2'))).toContain('a1')
    m.app.unmount()
  })

  test('a row without a project, and a lookup that misses, fall back to the documented labels', async () => {
    const get = jest.fn(async () => pageOf([row('r1', { projectId: null, actorId: 'u9', actorType: 'USER' })]))
    const m = mountInbox({ get, nameOf: () => null })
    await m.settle()
    expect(m.app.textOf(m.rowEl('r1'))).toContain(T.t('approvals.inbox.noProject'))
    expect(m.app.textOf(m.rowEl('r1'))).toContain('u9')
    m.app.unmount()
  })

  test('the project inbox labels rows with its own slug, and the pending tab sorts soonest expiry first', async () => {
    const get = jest.fn(async () => pageOf([
      row('late', { expiresAt: '2026-11-01T00:20:00.000Z' }),
      row('soon', { expiresAt: '2026-11-01T00:05:00.000Z' }),
    ]))
    const m = mountInbox({ get })
    await m.settle()
    const ids = m.app.find('li').map((n) => n.props['data-testid'])
    expect(ids).toEqual(['approval-request-row-soon', 'approval-request-row-late'])
    expect(m.app.textOf(m.rowEl('soon'))).toContain('sandbox')
    m.app.unmount()
  })

  test('the All tab labels every row with its status', async () => {
    const get = jest.fn(async () => pageOf([row('r1', { status: 'executed' })]))
    const m = mountInbox({ get, base: { kind: 'all' } })
    await m.settle()
    expect(m.byId('approval-request-status')).toHaveLength(0)
    ;(m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
    await m.settle()
    expect(m.app.textOf(m.byId('approval-request-status')[0])).toBe(T.t('approvals.inbox.status.executed'))
    m.app.unmount()
  })

  test('R3-40: a row names the requester and project from the API and shows when it was requested', async () => {
    const get = jest.fn(async () => pageOf([row('r1', {
      actorType: 'AGENT', actorId: 'cmagent123', actorName: 'Fleet bot', projectId: 'cmproj999', projectSlug: 'other',
      createdAt: '2026-11-01T00:00:00.000Z',
    })]))
    const m = mountInbox({ get, base: { kind: 'all' }, projectName: () => null as unknown as string })
    await m.settle()
    const text = m.app.textOf(m.rowEl('r1'))
    expect(text).toContain('Fleet bot')
    expect(text).toContain('other')
    expect(text).not.toContain('cmagent123')
    expect(text).not.toContain('cmproj999')
    expect(m.byId('approval-request-created')[0]?.props.datetime).toBe('2026-11-01T00:00:00.000Z')
    m.app.unmount()
  })

  test('R3-40: rejected and executed chips look different', async () => {
    const get = jest.fn(async () => pageOf([row('r1', { status: 'rejected' }), row('r2', { status: 'executed' })]))
    const m = mountInbox({ get, base: { kind: 'all' } })
    await m.settle()
    ;(m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
    await m.settle()
    const [rejected, executed] = m.byId('approval-request-status')
    expect(rejected?.props['data-status']).toBe('rejected')
    expect(executed?.props['data-status']).toBe('executed')
    expect(String(rejected?.props.class)).not.toBe(String(executed?.props.class))
    m.app.unmount()
  })

  test('an empty list words the empty state for the open tab', async () => {
    const get = jest.fn(async () => pageOf([]))
    const m = mountInbox({ get, base: { kind: 'all' } })
    await m.settle()
    const empty = m.app.one('[data-stub="empty-state"]')
    // The stub forwards the copy as a prop (the real EmptyState renders it in a <p>).
    expect(empty?.props.message).toBe(T.t('approvals.inbox.empty.pending'))
    m.app.unmount()
  })
})

describe('ApprovalRequestInbox — opening a row', () => {
  test('AC-1: opening a label.create row renders the registered real panel with its fetched detail', async () => {
    const detail = { ...detailOf(row('r1', { permissionKey: 'label.create' })), input: { name: 'urgent' } }
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([detail]) : detail))
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('r1')
    expect(m.byId('approval-request-panel')).toHaveLength(1)
    expect(m.app.text()).toContain('urgent')
    m.app.unmount()
  })

  test('AC-4: approving an open request posts its decision and trimmed comment', async () => {
    const detail = { ...detailOf(row('r1', { permissionKey: 'label.create' })), input: { label: 'new' } }
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([detail]) : detail))
    const post = jest.fn(async () => detail)
    const m = mountInbox({ get, post })
    await m.settle()
    await m.toggle('r1')
    const textarea = m.byId('approval-request-comment')[0]
    ;(textarea.props['onUpdate:modelValue'] as (value: string) => void)(' ok ')
    const form = m.app.one('form')
    if (!form) throw new Error('approval form was not rendered')
    ;(form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: () => undefined })
    await m.settle()
    expect(post).toHaveBeenCalledWith('/approvals/r1/decisions', { decision: 'approve', comment: 'ok' })
    m.app.unmount()
  })

  test('AC-8, AC-13, AC-14: refused decide toasts and refreshes the open detail', async () => {
    const detail = detailOf(row('r1', { permissionKey: 'label.create' }))
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([detail]) : detail))
    const post = jest.fn(async () => { throw new ApiError(403, 'forbidden') })
    const m = mountInbox({ get, post })
    await m.settle()
    await m.toggle('r1')
    const form = m.app.one('form')
    if (!form) throw new Error('approval form was not rendered')
    ;(form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: () => undefined })
    await m.settle()
    expect(post).toHaveBeenCalledWith('/approvals/r1/decisions', { decision: 'approve' })
    expect(get.mock.calls.filter(([path]) => path === '/approvals/r1')).toHaveLength(2)
    expect(m.toast.errors).toEqual(['forbidden'])
    m.app.unmount()
  })

  test('AC-7: a decide conflict reloads the list', async () => {
    const detail = detailOf(row('r1', { permissionKey: 'label.create' }))
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([detail]) : detail))
    const post = jest.fn(async () => { throw new ApiError(409, 'conflict') })
    const m = mountInbox({ get, post })
    await m.settle()
    await m.toggle('r1')
    const form = m.app.one('form')
    if (!form) throw new Error('approval form was not rendered')
    ;(form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: () => undefined })
    await m.settle()
    expect(get.mock.calls.filter(([path]) => path === '/approvals')).toHaveLength(2)
    expect(m.toast.errors).toEqual(['conflict'])
    m.app.unmount()
  })

  test('AC-13, AC-14, AC-15: refused cancel toasts and reloads detail and the list on 409', async () => {
    const own = row('r1', { actorType: 'USER', actorId: 'u2' })
    const detail = detailOf(own)
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([own]) : detail))
    const post = jest.fn(async () => { throw new ApiError(409, 'conflict') })
    const m = mountInbox({ get, post })
    await m.settle()
    await m.toggle('r1')
    ;(m.byId('approval-request-cancel')[0].props.onClick as () => void)()
    await m.settle()
    expect(post).toHaveBeenCalledWith('/approvals/r1/cancel')
    expect(get.mock.calls.filter(([path]) => path === '/approvals/r1')).toHaveLength(2)
    expect(get.mock.calls.filter(([path]) => path === '/approvals')).toHaveLength(2)
    expect(m.toast.errors).toEqual(['conflict'])
    m.app.unmount()
  })

  test('AC-7: opening a row fetches its detail', async () => {
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([row('r1')]) : detailOf(row('r1'))))
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('r1')
    expect(get).toHaveBeenCalledWith('/approvals/r1')
    expect(m.byId('approval-request-detail')).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-8: opening a row replaces the query with id, keeping unrelated entries', async () => {
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([row('r1')]) : detailOf(row('r1'))))
    const m = mountInbox({ get, query: { tab: 'all' } })
    await m.settle()
    await m.toggle('r1')
    expect(m.replace).toHaveBeenCalledWith({ query: { tab: 'all', id: 'r1' } })
    m.app.unmount()
  })

  test('AC-8 (edge): collapsing removes id again, and a route id opens that row on mount', async () => {
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([row('r1')]) : detailOf(row('r1'))))
    const m = mountInbox({ get, query: { id: 'r1' } })
    await m.settle()
    expect(get).toHaveBeenCalledWith('/approvals/r1')
    expect(m.byId('approval-request-detail')).toHaveLength(1)
    await m.toggle('r1')
    expect(m.replace).toHaveBeenLastCalledWith({ query: {} })
    expect(m.byId('approval-request-detail')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-8 (edge): a route id that is not on the loaded page still shows its row and detail', async () => {
    const get = jest.fn(async (path: string) => {
      if (path === '/approvals') return pageOf([row('other')])
      if (path === '/approvals/linked') return detailOf(row('linked', { permissionKey: 'fleet.job.shell.escalate' }))
      throw new Error(`unexpected GET ${path}`)
    })
    const m = mountInbox({ get, query: { id: 'linked' } })
    await m.settle()
    expect(get).toHaveBeenCalledWith('/approvals/linked')
    // The linked request is not in the page the list answered: it is rendered from its own detail.
    expect(m.byId('approval-request-row-linked')).toHaveLength(1)
    expect(m.rowEl('linked').props['data-linked']).toBe('true')
    expect(m.byId('approval-request-detail')).toHaveLength(1)
    expect(m.app.textOf(m.rowEl('linked'))).toContain(T.t('approvals.keys.fleet_job_shell_escalate'))
    expect(m.app.textOf(m.rowEl('linked'))).toContain(T.t('approvals.inbox.linked'))
    // Closing it leaves only the page the list answered.
    await m.toggle('linked')
    expect(m.byId('approval-request-row-linked')).toHaveLength(0)
    expect(m.byId('approval-request-row-other')).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-10: a failed detail fetch closes the row, drops id and toasts', async () => {
    const get = jest.fn(async (path: string) => {
      if (path === '/approvals') return pageOf([row('r1')])
      throw new ApiError(500, 'boom')
    })
    const m = mountInbox({ get, query: { id: 'r1' } })
    await m.settle()
    expect(get).toHaveBeenCalledWith('/approvals/r1')
    expect(m.replace).toHaveBeenCalledWith({ query: {} })
    expect(m.byId('approval-request-detail')).toHaveLength(0)
    expect(m.toast.errors).toEqual(['boom'])
    m.app.unmount()
  })
})

describe('ApprovalRequestInbox — frozen approval previews', () => {
  const editSummary = (id: string): ApprovalRequestSummary => row(id, { permissionKey: 'ticket.update' })
  const editDetail = (id: string, ticketBefore?: unknown): ApprovalRequestDetail => ({
    ...detailOf(editSummary(id)),
    input: { projectId: 'p1', threadId: null, jobId: null, args: { ref: 'KOD-42', priority: 'HIGH', description: '**Proposed**' } },
    details: ticketBefore === undefined ? null : { ticketBefore },
  })

  test('US-005 AC-1..3: detail lookup uses selected id and compares only submitted fields; view switches reuse it', async () => {
    const detail = editDetail('edit-1', { priority: 'MEDIUM', description: '**Original**', title: 'not submitted' })
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf([editSummary('edit-1')]) : detail)
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('edit-1')
    expect(get).toHaveBeenCalledWith('/approvals/edit-1')
    expect(m.byId('approval-preview-view-compare')).toHaveLength(1)
    expect(m.app.text()).toContain('Original at request time')
    expect(m.app.text()).not.toContain('not submitted')
    const reads = get.mock.calls.filter(([path]) => path === '/approvals/edit-1').length
    ;(m.byId('approval-preview-view-original')[0].props.onClick as () => void)()
    await m.settle()
    expect(m.app.text()).toContain(T.t('tickets.priority.MEDIUM'))
    ;(m.byId('approval-preview-view-proposed')[0].props.onClick as () => void)()
    await m.settle()
    expect(m.app.text()).toContain(T.t('tickets.priority.HIGH'))
    expect(get.mock.calls.filter(([path]) => path === '/approvals/edit-1')).toHaveLength(reads)
    m.app.unmount()
  })

  test('US-003 AC-9: an edit opened in the inbox shows the fields its comparison does not lay out', async () => {
    const detail = {
      ...editDetail('edit-1', { priority: 'MEDIUM', description: 'old' }),
      input: { projectId: 'p1', threadId: null, jobId: null, args: { ref: 'KOD-42', priority: 'HIGH', notify: 'mei', labels: ['ops'] } },
    }
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf([editSummary('edit-1')]) : detail)
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('edit-1')
    await m.settle()

    // The comparison lays out the priority; what it does not lay out is one labelled tree beside it.
    expect(m.byId('approval-preview-field-priority')).toHaveLength(1)
    const remainder = m.byId('approval-preview-edit-remainder')
    expect(remainder).toHaveLength(1)
    expect(m.app.textOf(remainder[0])).toContain('notify mei')
    expect(m.app.textOf(remainder[0])).toContain('labels 1 item')
    expect(m.app.textOf(remainder[0])).toContain('[0] ops')
    m.app.unmount()
  })

  test('US-003 AC-9: a closure and a link opened in the inbox show their own submitted leftovers', async () => {
    const close = {
      ...detailOf(row('close', { permissionKey: 'ticket.transition.close' })),
      input: { slug: 'sandbox', ref: 'KOD-42', body: 'Stale duplicate', notify: 'mei' },
    }
    const link = {
      ...detailOf(row('link', { permissionKey: 'ticket.link.add' })),
      input: { slug: 'sandbox', ref: 'KOD-42', link: { url: 'https://example.test/pr/1', linkType: 'pr', title: 'The PR' }, note: 'one batch' },
    }
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf([close, link]) : path.endsWith('/close') ? close : link)
    const m = mountInbox({ get })
    await m.settle()

    await m.toggle('close')
    await m.settle()
    const closure = m.byId('approval-preview-closure-remainder')
    expect(closure).toHaveLength(1)
    expect(m.app.textOf(closure[0])).toContain('notify mei')

    await m.toggle('close')
    await m.toggle('link')
    await m.settle()
    const rowRemainder = m.byId('approval-preview-link-remainder-1')
    expect(rowRemainder).toHaveLength(1)
    expect(m.app.textOf(rowRemainder[0])).toContain('title The PR')
    const batchRemainder = m.byId('approval-preview-links-remainder')
    expect(batchRemainder).toHaveLength(1)
    expect(m.app.textOf(batchRemainder[0])).toContain('note one batch')
    m.app.unmount()
  })

  test('US-005 AC-10: switching requests resets edit mode and batch item selection', async () => {
    const editA = editDetail('edit-a', { priority: 'MEDIUM', description: 'Original A' })
    const editB = { ...editDetail('edit-b', { priority: 'LOW', description: 'Original B' }), input: { projectId: 'p1', threadId: null, jobId: null, args: { ref: 'KOD-43', priority: 'HIGH', description: 'Proposed B' } } }
    const batchA = { ...detailOf(row('batch-a', { permissionKey: 'ticket.create' })), input: { projectId: 'p1', threadId: null, jobId: null, args: { tickets: [{ type: 'TASK', title: 'A1' }, { type: 'TASK', title: 'A2' }] } } }
    const batchB = { ...detailOf(row('batch-b', { permissionKey: 'ticket.create' })), input: { projectId: 'p1', threadId: null, jobId: null, args: { tickets: [{ type: 'TASK', title: 'B1' }, { type: 'TASK', title: 'B2' }] } } }
    const details = new Map([['edit-a', editA], ['edit-b', editB], ['batch-a', batchA], ['batch-b', batchB]])
    const summaries = [editSummary('edit-a'), editSummary('edit-b'), row('batch-a', { permissionKey: 'ticket.create' }), row('batch-b', { permissionKey: 'ticket.create' })]
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf(summaries) : details.get(path.slice('/approvals/'.length)))
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('edit-a')
    ;(m.byId('approval-preview-view-original')[0].props.onClick as () => void)()
    await m.settle()
    await m.toggle('edit-b')
    expect(m.byId('approval-preview-view-compare')).toHaveLength(1)
    expect(m.byId('approval-preview-view-original')[0].props['aria-pressed']).toBe(false)
    expect(m.app.text()).toContain('Proposed B')

    await m.toggle('edit-b')
    await m.toggle('batch-a')
    ;(m.byId('approval-preview-item-2')[0].props.onClick as () => void)()
    await m.settle()
    expect(m.app.textOf(m.byId('approval-preview-position')[0])).toBe('2 of 2')
    await m.toggle('batch-b')
    expect(m.app.textOf(m.byId('approval-preview-position')[0])).toBe('1 of 2')
    expect(m.byId('approval-preview-item-1')[0].props['aria-expanded']).toBe(false)
    expect(m.byId('approval-preview-item-2')[0].props['aria-expanded']).toBe(false)
    m.app.unmount()
  })

  test.each([undefined, { priority: 'MEDIUM' }, { priority: 42, description: '**Old**' }])('US-005 AC-7/14: incomplete history %p shows submitted-only without live ticket read', async (history) => {
    const detail = editDetail('edit-1', history)
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf([editSummary('edit-1')]) : detail)
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('edit-1')
    expect(m.byId('approval-preview-history-unavailable')).toHaveLength(1)
    expect(m.byId('approval-preview-view-compare')).toHaveLength(0)
    expect(m.app.text()).toContain('Proposed')
    expect(get.mock.calls.filter(([path]) => path.startsWith('/tickets'))).toHaveLength(0)
    m.app.unmount()
  })

  test('US-005 AC-12: nine-item batch posts one request decision only after approve is submitted', async () => {
    const tickets = Array.from({ length: 9 }, (_, index) => ({ type: 'TASK', title: `Ticket ${index + 1}` }))
    const batch = { ...detailOf(row('batch', { permissionKey: 'ticket.create' })), input: { projectId: 'p1', threadId: null, jobId: null, args: { tickets } } }
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf([batch]) : batch)
    const post = jest.fn(async () => batch)
    const m = mountInbox({ get, post })
    await m.settle()
    await m.toggle('batch')
    expect(m.byId('approval-preview-item-9')).toHaveLength(1)
    expect(post).not.toHaveBeenCalled()
    const form = m.app.one('form')
    if (!form) throw new Error('approval form was not rendered')
    ;(form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: () => undefined })
    await m.settle()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith('/approvals/batch/decisions', { decision: 'approve' })
    m.app.unmount()
  })

  test('US-005 AC-13: comparison labels follow selected locale', async () => {
    const detail = editDetail('edit-1', { priority: 'MEDIUM', description: 'old' })
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf([editSummary('edit-1')]) : detail)
    const m = mountInbox({ get, i18n: localeI18n(zhJson) })
    await m.settle()
    await m.toggle('edit-1')
    expect(m.app.text()).toContain('比较')
    expect(m.app.text()).toContain('请求时的原始值')
    expect(m.app.text()).toContain('描述')
    m.app.unmount()
  })

  test('US-005 AC-8/9: closure preserves reason text and link row keeps reference, URL and type together', async () => {
    const close = { ...detailOf(row('close', { permissionKey: 'ticket.transition.close' })), input: { slug: 'sandbox', ref: 'KOD-42', body: '**literal**\\nreason' } }
    const link = { ...detailOf(row('link', { permissionKey: 'ticket.link.add' })), input: { slug: 'sandbox', ref: 'KOD-42', link: { url: 'https://example.test/' + 'long'.repeat(50), linkType: 'pr' } } }
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf([close, link]) : path.endsWith('/close') ? close : link)
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('close')
    expect(m.app.text()).toContain('KOD-42')
    expect(m.app.text()).toContain('**literal**\\nreason')
    await m.toggle('close')
    await m.toggle('link')
    const linkRow = m.byId('approval-preview-link-1')[0]
    expect(m.app.textOf(linkRow)).toContain('KOD-42')
    expect(m.app.textOf(linkRow)).toContain('https://example.test/')
    expect(m.app.textOf(linkRow)).toContain('pr')
    m.app.unmount()
  })
})

describe('ApprovalRequestInbox — the enriched detail after a decision', () => {
  /** The decide answer carries the request but never its engine `details` block (the API enriches on read). */
  const decideAnswer = (over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail =>
    ({ ...detailOf(row('r1', { permissionKey: 'label.create', status: 'executed' })), details: null, ...over })

  function mountForDecide(getDetail: jest.Mock, post: jest.Mock) {
    const get = jest.fn(async (path: string) => (path === '/approvals'
      ? pageOf([row('r1', { permissionKey: 'label.create' })])
      : getDetail(path)))
    return mountInbox({ get, post })
  }

  async function approve(m: ReturnType<typeof mountInbox>): Promise<void> {
    const form = m.app.one('form')
    if (!form) throw new Error('approval form was not rendered')
    ;(form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: () => undefined })
    await m.settle()
  }

  test('a successful decide re-reads the request, because the POST answer has no details', async () => {
    let detailReads = 0
    const getDetail = jest.fn(async () => {
      detailReads += 1
      return detailReads === 1 ? detailOf(row('r1', { permissionKey: 'label.create' })) : decideAnswer()
    })
    const post = jest.fn(async () => decideAnswer())
    const m = mountForDecide(getDetail, post)
    await m.settle()
    await m.toggle('r1')
    await approve(m)

    expect(post).toHaveBeenCalledWith('/approvals/r1/decisions', { decision: 'approve' })
    // Opening the row was one read; the enriched answer the panel needs next is the second.
    expect(detailReads).toBe(2)
    m.app.unmount()
  })

  test('a failed decide re-read toasts nothing of its own: the decision is already on record', async () => {
    let detailReads = 0
    const getDetail = jest.fn(async () => {
      detailReads += 1
      if (detailReads === 1) return detailOf(row('r1', { permissionKey: 'label.create' }))
      throw new ApiError(500, 'read-down')
    })
    const post = jest.fn(async () => decideAnswer())
    const m = mountForDecide(getDetail, post)
    await m.settle()
    await m.toggle('r1')
    await approve(m)

    expect(post).toHaveBeenCalledTimes(1)
    expect(detailReads).toBe(2)
    // The write succeeded, so only its own refusal is a toast; the panel keeps the decision answer.
    expect(m.toast.errors).toEqual([])
    expect(m.byId('approval-request-detail')).toHaveLength(1)
    m.app.unmount()
  })

  test('a successful cancel re-reads the request too', async () => {
    const own = row('r1', { actorType: 'USER', actorId: 'u2' })
    let detailReads = 0
    const get = jest.fn(async (path: string) => {
      if (path === '/approvals') return pageOf([own])
      detailReads += 1
      return detailOf(own)
    })
    const post = jest.fn(async () => ({ ...detailOf(own), status: 'cancelled', details: null }))
    const m = mountInbox({ get, post })
    await m.settle()
    await m.toggle('r1')
    ;(m.byId('approval-request-cancel')[0].props.onClick as () => void)()
    await m.settle()

    expect(post).toHaveBeenCalledWith('/approvals/r1/cancel')
    expect(detailReads).toBe(2)
    m.app.unmount()
  })

  test('a poll that finds the open row settled re-reads its detail, so the outcome replaces the controls', async () => {
    let listed = row('r1', { permissionKey: 'fleet.budget.override' })
    const getOpen = jest.fn(async () => detailOf(listed))
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([listed]) : getOpen()))
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('r1')
    expect(getOpen).toHaveBeenCalledTimes(1)

    // Another approver settled it: the list says so on the next poll, the open detail does not.
    listed = row('r1', { permissionKey: 'fleet.budget.override', status: 'executed' })
    await m.poll()
    await m.settle()

    expect(getOpen).toHaveBeenCalledTimes(2)
    m.app.unmount()
  })

  test.each(['pending', 'all'])('a request that leaves the %s page is checked again before another decision', async (tab) => {
    let pending = true
    const get = jest.fn(async (path: string) => path === '/approvals'
      ? pageOf(pending ? [row('r1')] : [])
      : detailOf(row('r1', { status: pending ? 'pending' : 'executed' })))
    const m = mountInbox({ get })
    await m.settle()
    if (tab === 'all') {
      (m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
      await m.settle()
    }
    await m.toggle('r1')
    pending = false
    await m.poll()
    await m.settle()
    expect(m.rowEl('r1').props['data-status']).toBe('executed')
    expect(m.byId('approval-request-toggle')).toHaveLength(1)
    expect(m.app.one('form')).toBeUndefined()
    m.app.unmount()
  })

  test('a deep link cannot pin another project’s request under this project', async () => {
    const get = jest.fn(async (path: string) => path === '/approvals' ? pageOf([]) : detailOf(row('foreign', { projectId: 'p2' })))
    const m = mountInbox({ get, query: { id: 'foreign' } })
    await m.settle()
    expect(m.byId('approval-request-detail')).toHaveLength(0)
    expect(m.byId('approval-request-row-foreign')).toHaveLength(0)
    m.app.unmount()
  })

  test('a poll that finds the open row unchanged leaves its detail alone', async () => {
    const listed = row('r1', { permissionKey: 'fleet.budget.override' })
    const getOpen = jest.fn(async () => detailOf(listed))
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([listed]) : getOpen()))
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('r1')
    await m.poll()
    await m.settle()

    expect(getOpen).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })
})

describe('ApprovalRequestInbox — the URL names the open row', () => {
  const requests = (): ApprovalRequestSummary[] => [row('r1'), row('r2'), row('r3')]

  const detailFor = (path: string): ApprovalRequestDetail => {
    const id = path.replace('/approvals/', '')
    return detailOf(row(id, { permissionKey: 'label.create' }))
  }

  const mountWithRoute = (route: { query: Record<string, unknown> }, get: jest.Mock) =>
    mountInbox({ get, route })

  test('a notification for another request opens it while the page stays mounted', async () => {
    const route = Vue.reactive<{ query: Record<string, unknown> }>({ query: { id: 'r1' } })
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf(requests()) : detailFor(path)))
    const m = mountWithRoute(route, get)
    await m.settle()
    expect(m.app.find('[data-testid="approval-request-detail"]', m.rowEl('r1'))).toHaveLength(1)

    route.query = { id: 'r2' }
    await m.settle()

    expect(get).toHaveBeenCalledWith('/approvals/r2')
    expect(m.app.find('[data-testid="approval-request-detail"]', m.rowEl('r2'))).toHaveLength(1)
    // The previous request is closed: the URL names exactly one request.
    expect(m.app.find('[data-testid="approval-request-detail"]', m.rowEl('r1'))).toHaveLength(0)
    m.app.unmount()
  })

  test('back and forward move the open row with the URL', async () => {
    const route = Vue.reactive<{ query: Record<string, unknown> }>({ query: { id: 'r1' } })
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf(requests()) : detailFor(path)))
    const m = mountWithRoute(route, get)
    await m.settle()

    // Back to a URL without `id`: nothing is open, and no request is fetched for it.
    route.query = {}
    await m.settle()
    expect(m.byId('approval-request-detail')).toHaveLength(0)

    // Forward again: the request is re-read rather than remembered.
    route.query = { id: 'r3' }
    await m.settle()
    expect(get).toHaveBeenCalledWith('/approvals/r3')
    expect(m.app.find('[data-testid="approval-request-detail"]', m.rowEl('r3'))).toHaveLength(1)
    m.app.unmount()
  })

  test('a late answer for a request the URL no longer names cannot win', async () => {
    const route = Vue.reactive<{ query: Record<string, unknown> }>({ query: {} })
    const pending = new Map<string, (value: ApprovalRequestDetail) => void>()
    const get = jest.fn((path: string) => {
      if (path === '/approvals') return Promise.resolve(pageOf(requests()))
      return new Promise<ApprovalRequestDetail>((resolve) => { pending.set(path, resolve) })
    })
    const m = mountWithRoute(route, get)
    await m.settle()

    route.query = { id: 'r2' }
    await m.settle()
    route.query = { id: 'r3' }
    await m.settle()

    // The older request answers last: it must not replace the row the URL names now.
    pending.get('/approvals/r3')?.(detailFor('/approvals/r3'))
    await m.settle()
    pending.get('/approvals/r2')?.(detailFor('/approvals/r2'))
    await m.settle()

    expect(m.app.find('[data-testid="approval-request-detail"]', m.rowEl('r3'))).toHaveLength(1)
    expect(m.app.find('[data-testid="approval-request-detail"]', m.rowEl('r2'))).toHaveLength(0)
    m.app.unmount()
  })
})

describe('ApprovalRequestInbox — paging', () => {
  test('AC-9: Next asks for the next page on the All tab', async () => {
    const get = jest.fn(async () => pageOf([row('r1')], { hasNext: true, size: 20 }))
    const m = mountInbox({ get, base: { kind: 'all' } })
    await m.settle()
    ;(m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
    await m.settle()
    ;(m.byId('approvals-inbox-next')[0].props.onClick as () => void)()
    await m.settle()
    expect(get).toHaveBeenLastCalledWith('/approvals', { query: { size: '20', current: '2' } })
    m.app.unmount()
  })

  test('AC-9 (edge): Pending pages beyond 100 requests and All resets to its first page', async () => {
    const get = jest.fn(async () => pageOf([row('r1')], { hasNext: true, size: 20 }))
    const m = mountInbox({ get, base: { kind: 'all' } })
    await m.settle()
    ;(m.byId('approvals-inbox-next')[0].props.onClick as () => void)()
    await m.settle()
    expect(get).toHaveBeenLastCalledWith('/approvals', { query: { status: 'pending', size: '100', current: '2' } })
    ;(m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
    await m.settle()
    expect(m.byId('approvals-inbox-prev')[0].props.disabled).toBe(true)
    m.app.unmount()
  })
})

describe('ApprovalRequestInbox — live reload and polling', () => {
  test('AC-11: an approval_request event reloads the list once, after the 300 ms debounce', async () => {
    const get = jest.fn(async () => pageOf([row('r1')]))
    const m = mountInbox({ get })
    await m.settle()
    expect(get).toHaveBeenCalledTimes(1)
    expect(m.live()?.onApprovalRequest).toBeDefined()

    jest.useFakeTimers()
    m.live()?.onApprovalRequest?.(liveEvent('e1'))
    m.live()?.onApprovalRequest?.(liveEvent('e2'))
    jest.advanceTimersByTime(299)
    expect(get).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(1)
    jest.useRealTimers()
    await m.settle()

    expect(get).toHaveBeenCalledTimes(2)
    m.app.unmount()
  })

  test('the inbox polls through the visible-tab poller, starting at once', async () => {
    const get = jest.fn(async () => pageOf([]))
    const m = mountInbox({ get })
    await m.settle()
    expect(m.start).toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(1)
    await m.poll()
    expect(get).toHaveBeenCalledTimes(2)
    m.app.unmount()
  })
})

describe('ApprovalRequestInbox — failures', () => {
  test('AC-12: a 403 shows approvals.inbox.forbidden and stops polling', async () => {
    const get = jest.fn(async () => { throw new ApiError(40003, 'nope') })
    const m = mountInbox({ get })
    await m.settle()
    expect(m.app.textOf(m.byId('approvals-inbox-forbidden')[0])).toBe(T.t('approvals.inbox.forbidden'))
    expect(m.stop).toHaveBeenCalled()
    expect(m.byId('approvals-inbox-list')).toHaveLength(0)
    expect(m.toast.errors).toEqual([])
    m.app.unmount()
  })

  test('AC-13: a first load that fails shows approvals.inbox.loadFailed and toasts', async () => {
    const get = jest.fn(async () => { throw new ApiError(500, 'boom') })
    const m = mountInbox({ get })
    await m.settle()
    expect(m.toast.errors).toEqual(['boom'])
    expect(m.app.find('[data-stub="error-state"]')).toHaveLength(0)
    expect(m.app.textOf(m.byId('approvals-inbox-load-failed')[0])).toContain(T.t('approvals.inbox.loadFailed'))
    m.app.unmount()
  })

  test('AC-14: a later failure keeps the rows and shows approvals.inbox.stale', async () => {
    let fail = false
    const get = jest.fn(async () => {
      if (fail) throw new ApiError(500, 'boom')
      return pageOf([row('r1')])
    })
    const m = mountInbox({ get })
    await m.settle()
    expect(m.byId('approval-request-row-r1')).toHaveLength(1)
    fail = true
    await m.poll()
    await m.settle()
    expect(m.byId('approval-request-row-r1')).toHaveLength(1)
    expect(m.app.textOf(m.rowEl('r1'))).toContain('Ann')
    expect(m.app.textOf(m.byId('approvals-inbox-stale')[0])).toBe(T.t('approvals.inbox.stale'))
    expect(m.toast.errors).toEqual([])
    m.app.unmount()
  })
})

/** A promise the test settles by hand: the way to hold one request open while another one lands. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('ApprovalRequestInbox — a load can never spin forever (#435)', () => {
  test('a first load that never answers ends in the error state with a retry, not in Loading', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    const get = jest.fn(() => new Promise<never>(() => undefined))
    const m = mountInbox({ get })
    await m.settle()
    expect(m.app.find('[data-stub="loading-state"]')).toHaveLength(1)
    jest.advanceTimersByTime(APPROVAL_LIST_DEADLINE_MS + 1)
    await m.settle()
    expect(m.app.find('[data-stub="loading-state"]')).toHaveLength(0)
    expect(m.byId('approvals-inbox-load-failed')).toHaveLength(1)
    expect(m.byId('approvals-inbox-retry')).toHaveLength(1)
    m.app.unmount()
  })

  test('Retry shows Loading again and then the rows', async () => {
    let attempt = 0
    const second = deferred<ReturnType<typeof pageOf>>()
    const get = jest.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new ApiError(500, 'boom')
      return second.promise
    })
    const m = mountInbox({ get })
    await m.settle()
    expect(m.byId('approvals-inbox-load-failed')).toHaveLength(1)
    ;(m.byId('approvals-inbox-retry')[0].props.onClick as () => void)()
    await m.settle()
    expect(m.app.find('[data-stub="loading-state"]')).toHaveLength(1)
    expect(m.byId('approvals-inbox-load-failed')).toHaveLength(0)
    second.resolve(pageOf([row('r1')]))
    await m.settle()
    expect(m.app.find('[data-stub="loading-state"]')).toHaveLength(0)
    expect(m.byId('approval-request-row-r1')).toHaveLength(1)
    m.app.unmount()
  })

  test('a retry that never answers ends in the error state again', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    let attempt = 0
    const get = jest.fn(() => {
      attempt += 1
      return attempt === 1 ? Promise.reject(new ApiError(500, 'boom')) : new Promise<never>(() => undefined)
    })
    const m = mountInbox({ get })
    await m.settle()
    ;(m.byId('approvals-inbox-retry')[0].props.onClick as () => void)()
    await m.settle()
    jest.advanceTimersByTime(APPROVAL_LIST_DEADLINE_MS + 1)
    await m.settle()
    expect(m.app.find('[data-stub="loading-state"]')).toHaveLength(0)
    expect(m.byId('approvals-inbox-retry')).toHaveLength(1)
    m.app.unmount()
  })

  test('an initial load that answers after a live refresh does not overwrite the newer rows', async () => {
    const first = deferred<ReturnType<typeof pageOf>>()
    let call = 0
    const get = jest.fn(async () => {
      call += 1
      return call === 1 ? first.promise : pageOf([row('fresh')])
    })
    const m = mountInbox({ get })
    await m.settle()
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    m.live()?.onApprovalRequest?.(liveEvent('e1'))
    jest.advanceTimersByTime(300)
    await m.settle()
    expect(m.byId('approval-request-row-fresh')).toHaveLength(1)
    first.resolve(pageOf([]))
    await m.settle()
    expect(m.byId('approval-request-row-fresh')).toHaveLength(1)
    expect(m.app.find('[data-stub="loading-state"]')).toHaveLength(0)
    m.app.unmount()
  })

  test('an initial load that fails after a live refresh landed does not mark the list stale', async () => {
    const first = deferred<ReturnType<typeof pageOf>>()
    let call = 0
    const get = jest.fn(async () => {
      call += 1
      return call === 1 ? first.promise : pageOf([row('fresh')])
    })
    const m = mountInbox({ get })
    await m.settle()
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    m.live()?.onApprovalRequest?.(liveEvent('e1'))
    jest.advanceTimersByTime(300)
    await m.settle()
    first.reject(new ApiError(500, 'boom'))
    await m.settle()
    expect(m.byId('approvals-inbox-stale')).toHaveLength(0)
    expect(m.byId('approval-request-row-fresh')).toHaveLength(1)
    expect(m.toast.errors).toEqual([])
    m.app.unmount()
  })

  test('a superseded tab load never replaces the rows of the tab on screen', async () => {
    const pendingTab = deferred<ReturnType<typeof pageOf>>()
    let call = 0
    const get = jest.fn(async () => {
      call += 1
      return call === 1 ? pendingTab.promise : pageOf([row('all-row', { status: 'approved' })])
    })
    const m = mountInbox({ get })
    await m.settle()
    ;(m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
    await m.settle()
    expect(m.byId('approval-request-row-all-row')).toHaveLength(1)
    pendingTab.resolve(pageOf([row('pending-row')]))
    await m.settle()
    expect(m.byId('approval-request-row-pending-row')).toHaveLength(0)
    expect(m.byId('approval-request-row-all-row')).toHaveLength(1)
    m.app.unmount()
  })

  test('a load that times out after the page was left does not toast or write state', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    const get = jest.fn(() => new Promise<never>(() => undefined))
    const m = mountInbox({ get })
    await m.settle()
    m.app.unmount()
    jest.advanceTimersByTime(APPROVAL_LIST_DEADLINE_MS + 1)
    await m.settle()
    expect(m.toast.errors).toEqual([])
  })
})

/**
 * US-004: the review card of one frozen input, through the Inbox a reviewer actually opens.
 *
 * Every fixture below is a real frozen shape: the assistant wrapper the executor gates, and the two
 * fleet payloads the specialized panels own.
 */
describe('ApprovalRequestInbox — US-004: reviewing a frozen input', () => {
  /** The brief's nine-ticket batch: two explicit HIGH and seven that fall back to MEDIUM. */
  const NINE_TICKETS: Array<Record<string, unknown>> = [
    { type: 'BUG', title: 'Save fails on reconnect', description: 'Restore the unsent draft.', priority: 'HIGH' },
    { type: 'TASK', title: 'Document recovery steps', description: 'Write down what we did.', priority: 'HIGH' },
    { type: 'TASK', title: 'Add a retry counter', description: 'Count retries per session.' },
    { type: 'BUG', title: 'Draft survives a crash', description: 'Keep the draft on disk.' },
    { type: 'TASK', title: 'Notify on permanent failure', description: 'One toast when it gives up.' },
    { type: 'ENHANCEMENT', title: 'Show the last sync' },
    { type: 'TASK', title: 'Trim the offline queue', description: 'Drop the oldest after 100.' },
    { type: 'QUESTION', title: 'Should drafts expire?' },
    { type: 'TASK', title: 'Log the reconnect path', description: 'Debug the next failure.' },
  ]

  const creationDetail = (
    tickets: Array<Record<string, unknown>> = NINE_TICKETS,
    over: Partial<ApprovalRequestDetail> = {},
  ): ApprovalRequestDetail => ({
    ...detailOf(row('r1', { permissionKey: 'ticket.create', actorName: 'Mei' })),
    input: { projectId: 'p1', threadId: null, jobId: null, args: { tickets } },
    ...over,
  })

  const BASH_PAYLOAD = {
    command: 'rm -rf build', commandTruncated: false, maskedCount: 1, root: '/repo', stage: 'run',
    storyId: 's1', featureName: 'fleet-ui', reason: 'destructive command', options: ['allow', 'deny'],
    rawDetail: null,
  }

  const bashDetail = (): ApprovalRequestDetail => ({
    ...detailOf(row('bash', { permissionKey: 'fleet.job.shell.escalate' })),
    input: { jobId: 'j1', leaseEpoch: 3, naxAskId: 'ask-1', payload: BASH_PAYLOAD },
    details: { kind: 'bash', jobId: 'j1', resolvedBy: null, outcome: null },
  })

  const budgetDetail = (): ApprovalRequestDetail => ({
    ...detailOf(row('budget', { permissionKey: 'fleet.budget.override' })),
    input: {
      policyId: 'pol1', scopeType: 'project', scopeId: 'p1', windowKind: 'calendar_month_utc',
      windowStart: '2026-10-01T00:00:00.000Z', spentUsd: '10.0000', amountUsd: '20.0000',
      requestedAt: '2026-10-03T10:00:00.000Z',
    },
    details: { kind: 'budget', policyId: 'pol1', resolvedBy: null, outcome: null, requeueCandidates: [], requeueCandidatesTruncated: false },
  })

  /** A page holding one request, whose detail is that same request. */
  function mountOne(detail: ApprovalRequestDetail, options: Partial<MountOptions> = {}) {
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([detail]) : detail))
    return mountInbox({ get, ...options })
  }

  /** What one card line says, whitespace-collapsed. */
  const lineTexts = (m: ReturnType<typeof mountInbox>, testid: string): string[] =>
    m.app.find('li', m.byId(testid)[0]).map((line) => m.app.textOf(line))

  test('AC-1: opening a row decodes the loaded detail in the shared preview', async () => {
    const detail = creationDetail()
    const decode = jest.fn(previewModule.decodeApprovalPreview as (value: ApprovalRequestDetail) => unknown)
    const m = mountOne(detail, {
      alias: { '~/lib/approval-preview': { ...previewModule, decodeApprovalPreview: decode } },
    })
    await m.settle()
    // Nothing is decoded until a row is opened: the list rows carry no input.
    expect(decode).not.toHaveBeenCalled()

    await m.toggle('r1')

    expect(decode).toHaveBeenCalledWith(detail)
    // …and the answer is what the card renders.
    expect(m.app.textOf(m.byId('approval-preview-scope')[0])).toBe(T.t('approvals.preview.creation.scopeMany', { count: 9 }))
    m.app.unmount()
  })

  test('AC-2: a nine-ticket row renders nine numbered rows in input order', async () => {
    const m = mountOne(creationDetail())
    await m.settle()
    await m.toggle('r1')

    const ids = Array.from({ length: 9 }, (_, i) => `approval-preview-item-${i + 1}`)
    expect(ids.filter((id) => m.byId(id).length > 0)).toEqual(ids)
    const titles = ids.map((_, i) => m.app.textOf(m.byId(`approval-preview-title-${i + 1}`)[0]))
    expect(titles).toEqual(NINE_TICKETS.map((ticket) => ticket.title))
    // Each row also words its own type and priority, so the two HIGH rows are visible at a glance.
    expect(m.app.textOf(m.byId('approval-preview-item-1')[0])).toContain('Bug')
    expect(m.app.textOf(m.byId('approval-preview-item-1')[0])).toContain('High')
    expect(m.app.textOf(m.byId('approval-preview-item-3')[0])).toContain('Task')
    expect(m.app.textOf(m.byId('approval-preview-item-3')[0])).toContain('Medium')
    m.app.unmount()
  })

  test('AC-3: the mixed batch shows two HIGH and seven MEDIUM', async () => {
    const m = mountOne(creationDetail())
    await m.settle()
    await m.toggle('r1')

    const counts = m.app.textOf(m.byId('approval-preview-counts')[0])
    expect(counts).toContain(T.t('approvals.preview.creation.count', { count: 2, priority: T.t('tickets.priority.HIGH') }))
    expect(counts).toContain(T.t('approvals.preview.creation.count', { count: 7, priority: T.t('tickets.priority.MEDIUM') }))
    // Only the priorities the batch actually carries are listed.
    expect(m.app.find('span', m.byId('approval-preview-counts')[0])).toHaveLength(2)
    m.app.unmount()
  })

  test('AC-4: the nine creations read as one approval beside the decide controls', async () => {
    const m = mountOne(creationDetail())
    await m.settle()
    await m.toggle('r1')

    // The scope line: nine items, one decision.
    expect(m.app.textOf(m.byId('approval-preview-scope')[0])).toBe('Create 9 tickets')
    expect(m.app.textOf(m.byId('approval-preview-decisions')[0])).toBe('One decision')
    // The controls say what they approve, and they are the parent's — the card never decides.
    const form = m.app.one('form')
    if (!form) throw new Error('the decide form was not rendered')
    expect(m.app.textOf(m.app.find('[data-testid="approval-request-approved-scope"]', form)[0] as never)).toBe(
      'Approve creating 9 tickets',
    )
    expect(m.app.find('[data-testid="approval-request-approve"]', form)).toHaveLength(1)
    expect(m.app.find('[data-testid="approval-request-reject"]', form)).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-5: a pending batch shows the project, the requester and the time left', async () => {
    const m = mountOne(creationDetail())
    await m.settle()
    await m.toggle('r1')

    const context = m.app.textOf(m.byId('approval-request-context')[0])
    expect(context).toContain('sandbox')
    expect(context).toContain(T.t('approvals.preview.context.requestedBy', { name: 'Mei' }))
    // 2026-11-01T00:10:00Z, read at the fixed 2026-11-01T00:00:00Z clock.
    expect(context).toContain(T.t('approvals.preview.context.expiresIn', { time: '10:00' }))
    m.app.unmount()
  })

  test('AC-12: unknown, ambiguous and invalid payloads render as a labelled tree with array indices', async () => {
    // A payload no operation claims: nested containers, every scalar kind and an empty container.
    const m = mountOne({
      ...detailOf(row('unknown', { permissionKey: 'label.create' })),
      input: { nested: { list: [1, null, false, 0, {}], empty: {} }, flag: false, html: '<script>bad</script>' },
    })
    await m.settle()
    await m.toggle('unknown')

    expect(m.byId('approval-preview-tree')).toHaveLength(1)
    const lines = lineTexts(m, 'approval-preview-tree')
    // Indices are explicit, a container says how many entries it holds, and `null`, `false` and `0` each
    // read as themselves rather than as a shared blank.
    expect(lines).toEqual([
      `nested ${T.t('approvals.preview.tree.fields', { count: 2 })}`,
      `list ${T.t('approvals.preview.tree.items', { count: 5 })}`,
      '[0] 1',
      '[1] null',
      '[2] false',
      '[3] 0',
      `[4] ${T.t('approvals.preview.tree.fields', { count: 0 })}`,
      `empty ${T.t('approvals.preview.tree.fields', { count: 0 })}`,
      'flag false',
      'html <script>bad</script>',
    ])
    // The value that looks like markup stayed text: nothing in the card is parsed as HTML.
    expect(m.app.find('script')).toHaveLength(0)
    m.app.unmount()

    // A payload that is both wrappers at once, and a batch with an incomplete item: neither is guessed
    // into rows, and both keep the labelled tree and their own fields.
    for (const [id, input] of [
      ['ambiguous', { projectId: 'p1', threadId: null, jobId: null, args: { tickets: NINE_TICKETS }, slug: 'sandbox' }],
      ['invalid', { projectId: 'p1', threadId: null, jobId: null, args: { tickets: [{ type: 'BUG' }] } }],
    ] as Array<[string, unknown]>) {
      const each = mountOne({ ...detailOf(row(id, { permissionKey: 'ticket.create' })), input })
      await each.settle()
      await each.toggle(id)
      expect([id, each.byId('approval-preview-tree').length]).toEqual([id, 1])
      expect([id, each.byId('approval-preview-items').length]).toEqual([id, 0])
      each.app.unmount()
    }
  })

  test('AC-13: generic, Bash and budget details each carry one closed raw disclosure', async () => {
    const fixtures: Array<[string, ApprovalRequestDetail]> = [
      ['generic', { ...detailOf(row('r1', { permissionKey: 'label.create' })), input: { html: '<script>bad</script>', meta: { a: 1 } } }],
      ['bash', bashDetail()],
      ['budget', budgetDetail()],
    ]

    for (const [name, detail] of fixtures) {
      const m = mountOne(detail)
      await m.settle()
      await m.toggle('r1')

      const disclosures = m.app.find('[data-testid="approval-request-raw"]')
      expect([name, disclosures.length]).toEqual([name, 1])
      // Closed until asked for: the card shows the review, not a wall of JSON.
      expect([name, disclosures[0]?.props.open]).toEqual([name, undefined])
      expect(m.app.textOf(disclosures[0] as never)).toContain(T.t('approvals.panel.rawInput'))
      // The server's frozen input, pretty-printed, escaped: the markup inside it stays text.
      expect([name, m.app.one('[data-testid="approval-request-input"]')?.children[0]?.text])
        .toEqual([name, JSON.stringify(detail.input, null, 2)])
      // The shared preview renders no second disclosure of the same input.
      expect([name, m.app.find('[data-testid="approval-preview-raw"]').length]).toEqual([name, 0])
      m.app.unmount()
    }
  })

  test('AC-14: the Bash and budget specialized views stay available', async () => {
    const bash = bashDetail()
    const budget = budgetDetail()
    const get = jest.fn(async (path: string) => {
      if (path === '/approvals') return pageOf([bash, budget])
      if (path === '/approvals/bash') return bash
      if (path === '/approvals/budget') return budget
      throw new Error(`unexpected GET ${path}`)
    })
    const m = mountInbox({ get })
    await m.settle()

    await m.toggle('bash')
    expect(m.byId('approval-request-bash-panel')).toHaveLength(1)
    expect(m.app.textOf(m.byId('approval-request-bash-command')[0])).toBe('rm -rf build')
    // A fleet key is answered through its own panel, never the generic form.
    expect(m.byId('approval-request-approve')).toHaveLength(0)

    await m.toggle('budget')
    expect(m.byId('approval-request-budget-panel')).toHaveLength(1)
    expect(m.app.textOf(m.byId('approval-request-budget-summary')[0])).toContain('$10.00')
    expect(m.byId('approval-request-budget-raise')).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-15: the preview controls read in English and in Chinese', async () => {
    const zh = localeI18n(zhJson as unknown as Record<string, unknown>)
    const open = async (i18n: MountOptions['i18n']) => {
      const m = mountOne(creationDetail(), { i18n })
      await m.settle()
      await m.toggle('r1')
      return m
    }

    const english = await open(enI18n())
    expect(english.app.textOf(english.byId('approval-preview-expand-all')[0])).toBe('Expand all')
    expect(english.app.textOf(english.byId('approval-preview-previous')[0])).toBe('Previous item')
    expect(english.app.textOf(english.byId('approval-preview-next')[0])).toBe('Next item')
    expect(english.app.textOf(english.byId('approval-preview-position')[0])).toBe('1 of 9')
    english.app.unmount()

    const chinese = await open(zh)
    expect(chinese.app.textOf(chinese.byId('approval-preview-expand-all')[0])).toBe('全部展开')
    expect(chinese.app.textOf(chinese.byId('approval-preview-previous')[0])).toBe('上一项')
    expect(chinese.app.textOf(chinese.byId('approval-preview-next')[0])).toBe('下一项')
    expect(chinese.app.textOf(chinese.byId('approval-preview-position')[0])).toBe('第 1 项，共 9 项')
    chinese.app.unmount()
  })
})

/**
 * US-009 (02-01): the inbox's half of the expired-request seam.
 *
 * The panel mounted here is the real one: it is the only thing that knows the countdown has run past
 * the request's `expiresAt`, so these cases assert what its `expired` event makes the inbox do.
 */
describe('ApprovalRequestInbox — US-009: an expired pending request', () => {
  const BUDGET_INPUT = {
    policyId: 'pol1', scopeType: 'project', scopeId: 'p1', windowKind: 'calendar_month_utc',
    windowStart: '2026-10-01T00:00:00.000Z', spentUsd: '10.0000', amountUsd: '20.0000',
    requestedAt: '2026-10-03T10:00:00.000Z',
  }

  /** A pending fleet.budget.override row whose expiry is before the countdown at NOW (23:59 the day before). */
  const expiredRow = (id = 'r1'): ApprovalRequestSummary =>
    row(id, { permissionKey: 'fleet.budget.override', expiresAt: '2026-10-31T23:59:00.000Z' })

  const budgetDetail = (over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail => ({
    ...detailOf(expiredRow()),
    input: BUDGET_INPUT,
    details: {
      kind: 'budget', policyId: 'pol1', resolvedBy: null, outcome: null,
      requeueCandidates: [], requeueCandidatesTruncated: false,
    },
    ...over,
  })

  const readsOf = (get: jest.Mock, path = '/approvals/r1'): number =>
    get.mock.calls.filter(([requested]) => requested === path).length

  test('AC-4: the expired request is re-read exactly once and renders the settled answer', async () => {
    const pending = budgetDetail()
    const settled = budgetDetail({ status: 'executed', settledAt: '2026-11-01T00:00:00.000Z' })
    let answered = 0
    const get = jest.fn(async (path: string) => {
      if (path === '/approvals') return pageOf([expiredRow()])
      answered += 1
      return answered === 1 ? pending : settled
    })
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('r1')

    // Opening the row is one read; the panel's expiry event is exactly one more, never a loop.
    expect(readsOf(get)).toBe(2)
    expect(m.byId('approval-request-expiry-checking')).toHaveLength(0)
    expect(m.byId('approval-request-budget-raise')).toHaveLength(0)
    expect(m.byId('approval-request-expiry-retry')).toHaveLength(0)
    expect(m.app.textOf(m.byId('approval-request-outcome-status')[0])).toContain(T.t('approvals.inbox.status.executed'))
    m.app.unmount()
  })

  test('AC-5: a failed re-read keeps the detail, offers common.retry, and clicking it reads again', async () => {
    const pending = budgetDetail()
    const settled = budgetDetail({ status: 'executed', settledAt: '2026-11-01T00:00:00.000Z' })
    let answered = 0
    const get = jest.fn(async (path: string) => {
      if (path === '/approvals') return pageOf([expiredRow()])
      answered += 1
      if (answered === 1) return pending
      if (answered === 2) throw new ApiError(500, 'boom')
      return settled
    })
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('r1')

    expect(readsOf(get)).toBe(2)
    // The detail the row opened with is still on screen: no decide controls, the checking copy stays,
    // and a background re-read that failed raises no toast of its own.
    expect(m.byId('approval-request-expiry-checking')).toHaveLength(1)
    expect(m.byId('approval-request-budget-raise')).toHaveLength(0)
    expect(m.byId('approval-request-budget-keep')).toHaveLength(0)
    expect(m.toast.errors).toEqual([])
    const retry = m.byId('approval-request-expiry-retry')
    expect(retry).toHaveLength(1)
    expect(m.app.textOf(retry[0] as never)).toBe(T.t('common.retry'))

    ;(retry[0]?.props.onClick as () => void)()
    await m.settle()

    expect(readsOf(get)).toBe(3)
    // The retry answered settled: nothing left to check, retry or decide.
    expect(m.byId('approval-request-expiry-retry')).toHaveLength(0)
    expect(m.byId('approval-request-expiry-checking')).toHaveLength(0)
    expect(m.app.textOf(m.byId('approval-request-outcome-status')[0])).toContain(T.t('approvals.inbox.status.executed'))
    m.app.unmount()
  })

  test('AC-5: an answer still pending and expired keeps checking, offers common.retry and does not re-read itself', async () => {
    const pending = budgetDetail()
    const get = jest.fn(async (path: string) => (path === '/approvals' ? pageOf([expiredRow()]) : pending))
    const m = mountInbox({ get })
    await m.settle()
    await m.toggle('r1')

    expect(readsOf(get)).toBe(2)
    expect(m.byId('approval-request-expiry-checking')).toHaveLength(1)
    expect(m.byId('approval-request-budget-raise')).toHaveLength(0)
    const retry = m.byId('approval-request-expiry-retry')
    expect(retry).toHaveLength(1)
    expect(m.app.textOf(retry[0] as never)).toBe(T.t('common.retry'))

    // The re-read replaced the panel's `request` prop with the same expired request: no second read.
    await m.settle()
    expect(readsOf(get)).toBe(2)

    ;(retry[0]?.props.onClick as () => void)()
    await m.settle()

    expect(readsOf(get)).toBe(3)
    expect(m.byId('approval-request-expiry-checking')).toHaveLength(1)
    expect(m.byId('approval-request-expiry-retry')).toHaveLength(1)
    expect(m.byId('approval-request-budget-raise')).toHaveLength(0)
    m.app.unmount()
  })
})
