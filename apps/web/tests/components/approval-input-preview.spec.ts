import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals'
import { dirname } from 'node:path'
import type { ApprovalRequestDetail } from '../../lib/approval-requests'

/**
 * US-004 AC-6 to AC-11: the read-only card an approver reads one frozen request through.
 *
 * A reviewer's guarantees here are behavioural in the browser — an activation that a keyboard produces,
 * focus that moves to the adjacent item, a scroll confined to the review area — so these tests mount the
 * real component in jsdom (Vue's DOM renderer) instead of the fake-node renderer:
 *
 * - `marked` is ESM-only and jest's CommonJS runtime cannot load it, so it is doubled with the same
 *   string rules `tests/lib/markdown.spec.ts` uses. The sanitizer is the **real** `isomorphic-dompurify`,
 *   so AC-7 asserts what the production pipeline removes, not what a double would.
 * - jsdom has no layout engine: `scrollIntoView` is installed on the prototype below so AC-10 can see
 *   that the review area (the only scroll container) was asked to bring the item into view.
 */

jest.mock('marked', () => {
  const render = (input: string): string => String(input ?? '')
    .replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*([^*]|$)/g, '$1<em>$2</em>$3')
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img src="$2" alt="$1">')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^(?!<[a-z])(.*\S.*)$/gm, '<p>$1</p>')
  return { __esModule: true, marked: { parse: (input: string) => render(input) } }
})

// jsdom is not a dependency of this package: it comes with the production sanitizer, which needs it too.
const sanitizerEntry = require.resolve('isomorphic-dompurify')
const jsdomEntry = require.resolve('jsdom', { paths: [dirname(sanitizerEntry)] })
const nodeLoader = require('module').Module as unknown as { _load: (id: string, parent: unknown, isMain: boolean) => unknown }
const { JSDOM } = nodeLoader._load(jsdomEntry, null, false) as {
  JSDOM: new (html: string, options?: { url?: string }) => { window: Window & typeof globalThis }
}
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'MouseEvent', 'navigator']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
}

/** Every `scrollIntoView` call the component makes: `{ el, options }`, in order. */
const scrollCalls: Array<{ el: HTMLElement; options?: ScrollIntoViewOptions }> = []
Object.defineProperty(dom.window.Element.prototype, 'scrollIntoView', {
  configurable: true,
  writable: true,
  value: function scrollIntoView(this: HTMLElement, options?: ScrollIntoViewOptions) {
    scrollCalls.push({ el: this, options })
  },
})

type MountHelpers = typeof import('../helpers/mount-sfc')
let helpers!: MountHelpers
let harness!: typeof import('../helpers/fleet-harness')
let Vue!: typeof import('vue')

/** Vue's runtime-dom captures `document` on import, so it is imported after the jsdom globals exist. */
beforeAll(async () => {
  helpers = await import('../helpers/mount-sfc')
  harness = await import('../helpers/fleet-harness')
  Vue = await import('vue')
})

const T = () => harness.enI18n()

/** One ticket as `koda_create_tickets` freezes it. */
interface FrozenTicket {
  type: string
  title: string
  description?: string | null
  priority?: string
}

/** The assistant wrapper the executor freezes a gated tool input in (null thread and job on the MCP path). */
const assistantCreation = (tickets: FrozenTicket[]): Record<string, unknown> => ({
  projectId: 'p1', threadId: null, jobId: null, args: { tickets },
})

const summary = {
  id: 'r1', projectId: 'p1', actorType: 'USER' as const, actorId: 'u1', onBehalfOfType: null, onBehalfOfId: null,
  origin: 'assistant', redeem: false, requiredMode: 'human' as const, status: 'pending' as const, satisfiedBy: null,
  approverType: null, approverId: null, expiresAt: '2026-11-01T00:10:00.000Z', decidedAt: null, settledAt: null,
  createdAt: '2026-10-31T23:59:00.000Z',
}

const creationDetail = (tickets: FrozenTicket[], over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail => ({
  ...summary, permissionKey: 'ticket.create', input: assistantCreation(tickets), result: null, details: null, decisions: [],
  ...over,
})

/** The brief's nine-ticket batch: two explicit HIGH, seven that fall back to MEDIUM. */
const MIXED_BATCH: FrozenTicket[] = [
  { type: 'BUG', title: 'Save fails on reconnect', description: '**Restore** the unsent draft before retrying.', priority: 'HIGH' },
  { type: 'TASK', title: 'Document recovery steps', description: 'Write down what we did.', priority: 'HIGH' },
  { type: 'TASK', title: 'Add a retry counter', description: 'Count retries per session.' },
  { type: 'BUG', title: 'Draft survives a crash', description: 'Keep the draft on disk.' },
  { type: 'TASK', title: 'Notify on permanent failure', description: 'One toast when it gives up.' },
  { type: 'ENHANCEMENT', title: 'Show the last sync' },
  { type: 'TASK', title: 'Trim the offline queue', description: 'Drop the oldest after 100.' },
  { type: 'QUESTION', title: 'Should drafts expire?' },
  { type: 'TASK', title: 'Log the reconnect path', description: 'Debug the next failure.' },
]

interface Mounted {
  app: ReturnType<typeof Vue.createApp>
  container: HTMLElement
  unmount: () => void
  byId: (id: string) => HTMLElement | null
  allId: (id: string) => HTMLElement[]
}

let mountedApps: Mounted[] = []

/** Mounts the real component in jsdom under Vue's DOM renderer. */
function mount(detail: ApprovalRequestDetail, props: Record<string, unknown> = {}): Mounted {
  const component = helpers.loadSfc(helpers.webFile('components', 'approvals', 'ApprovalInputPreview.vue'), {
    useI18n: () => T(),
  })
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const app = Vue.createApp(component as never, { detail, ...props } as never)
  app.component('NuxtLink', Vue.defineComponent({
    inheritAttrs: false,
    props: { to: { type: String, default: '' } },
    setup(props: { to: string }, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) {
      return () => Vue.h('a', { ...attrs, href: props.to }, slots.default?.() as never)
    },
  }))
  // The real shadcn button renders a native <button>, which is what makes the control keyboard-operable.
  app.component('Button', Vue.defineComponent({
    inheritAttrs: false,
    setup(_props: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) {
      return () => Vue.h('button', { type: 'button', ...attrs }, slots.default?.() as never)
    },
  }))
  app.mount(container)
  const mounted: Mounted = {
    app,
    container,
    unmount: () => { app.unmount(); container.remove() },
    byId: (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`),
    allId: (id: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)],
  }
  mountedApps.push(mounted)
  return mounted
}

afterEach(() => {
  for (const mounted of mountedApps) mounted.unmount()
  mountedApps = []
  scrollCalls.length = 0
})

/** Lets the re-render a click triggers settle. */
async function settle(): Promise<void> {
  await Vue.nextTick()
  await Vue.nextTick()
}

/**
 * Activates a native control the way a keyboard does: the control is focused, then the browser's own
 * activation event is dispatched — a `click` with `detail` 0, which is what Enter or Space on a focused
 * button produces (a pointer click carries a press count of 1).
 */
function pressByKeyboard(el: HTMLElement | null): HTMLElement {
  if (el === null) throw new Error('expected the control to be rendered')
  el.focus()
  expect(dom.window.document.activeElement).toBe(el)
  el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }))
  return el
}

const textOf = (node: Element | null): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim()

/** The lines of one labelled tree, label and value as they read. */
function treeLines(m: Mounted, testid: string): string[] {
  const tree = m.byId(testid)
  if (tree === null) throw new Error(`expected ${testid} to be rendered`)
  return [...tree.querySelectorAll('li')].map((line) => textOf(line))
}

/** One edit field's row: the element that holds that field's label and its value cell(s) together. */
function fieldRow(m: Mounted, key: string): HTMLElement {
  const row = m.byId(`approval-preview-field-${key}`)
  if (row === null) throw new Error(`expected the ${key} field row to be rendered`)
  return row
}

/** The desktop column count of a field row: how many `minmax()` tracks its grid template declares. */
function columnsOf(m: Mounted, key: string): number {
  const template = /md:grid-cols-\[(.*?)\]/.exec(fieldRow(m, key).className)?.[1] ?? ''
  return template.split('minmax').length - 1
}

/** The direct children of a field row, each as the text it reads — one cell per grid column. */
const cellsOf = (m: Mounted, key: string): string[] => [...fieldRow(m, key).children].map((cell) => textOf(cell))

describe('ApprovalInputPreview — one ticket batch item', () => {
  test('AC-6: an initially collapsed description opens as formatted Markdown on keyboard activation', async () => {
    const m = mount(creationDetail(MIXED_BATCH))
    const item = m.byId('approval-preview-item-1')

    // The description starts closed: the row shows the ticket, never its body.
    expect(item).not.toBeNull()
    expect(item?.getAttribute('aria-expanded')).toBe('false')
    expect(m.byId('approval-preview-description-1')).toBeNull()
    expect(textOf(m.container)).not.toContain('Restore the unsent draft before retrying.')

    pressByKeyboard(item)
    await settle()

    const region = m.byId('approval-preview-description-1')
    expect(region).not.toBeNull()
    expect(item?.getAttribute('aria-expanded')).toBe('true')
    // Formatted Markdown: the frozen `**Restore**` reached the DOM as an element, not as source text.
    expect(region?.querySelector('strong')?.textContent).toBe('Restore')
    expect(textOf(region)).toContain('Restore the unsent draft before retrying.')
  })

  test('AC-7: a hostile description leaves no executable markup, unsafe link or remote image', async () => {
    const hostile = [
      '**Reconnect** fails',
      '<script>alert(1)</script>',
      '<img src="https://evil.test/track.png" onerror="alert(2)">',
      '[click me](javascript:alert(3))',
      '![pixel](https://evil.test/pixel.png)',
      '[remote](https://evil.test/x)',
    ].join('\n\n')
    const m = mount(creationDetail([{ type: 'BUG', title: 'Reconnect fails', description: hostile }]))
    pressByKeyboard(m.byId('approval-preview-item-1'))
    await settle()

    const region = m.byId('approval-preview-description-1')
    expect(region).not.toBeNull()
    expect(region?.querySelector('script')).toBeNull()
    // No remote image is fetched from approved-to-display text.
    expect(region?.querySelector('img')).toBeNull()
    expect(region?.innerHTML ?? '').not.toMatch(/onerror/i)
    expect(region?.innerHTML ?? '').not.toContain('javascript:')
    // A safe link keeps its text and its target; the `javascript:` one is neutralized (no href at all).
    const hrefs = [...(region?.querySelectorAll('a') ?? [])]
      .map((link) => link.getAttribute('href'))
      .filter((href): href is string => href !== null)
    expect(hrefs).toEqual(['https://evil.test/x'])
    const text = textOf(region)
    expect(text).toContain('Reconnect fails')
    expect(text).toContain('click me')
    expect(text).not.toContain('alert(1)')
  })

  test('AC-8: invisible control characters in displayed ticket text are shown as markers', async () => {
    const m = mount(creationDetail([
      { type: 'BUG', title: 'Save\u202Efails\u200Bnow', description: 'Body \u202Ewith \u200Binvisibles' },
    ]))

    // The row's own text: a bidi override can never hide the rest of the title.
    expect(textOf(m.byId('approval-preview-title-1'))).toBe('Save<U+202E>fails<U+200B>now')

    pressByKeyboard(m.byId('approval-preview-item-1'))
    await settle()

    const text = textOf(m.byId('approval-preview-description-1'))
    expect(text).toContain('Body <U+202E>with <U+200B>invisibles')
  })

  test('AC-9: Expand all opens every description and Collapse all closes them again', async () => {
    const m = mount(creationDetail(MIXED_BATCH))
    const control = () => m.byId('approval-preview-expand-all')
    const descriptionIds = MIXED_BATCH.map((_, i) => `approval-preview-description-${i + 1}`)

    expect(textOf(control())).toBe(T().t('approvals.preview.expandAll'))
    expect(descriptionIds.filter((id) => m.byId(id) !== null)).toEqual([])

    pressByKeyboard(control())
    await settle()

    // Every row disclosed its own description — the two without one say so.
    expect(descriptionIds.filter((id) => m.byId(id) !== null)).toEqual(descriptionIds)
    expect(textOf(m.byId('approval-preview-description-6'))).toContain(T().t('approvals.preview.noDescription'))
    expect(textOf(control())).toBe(T().t('approvals.preview.collapseAll'))

    pressByKeyboard(control())
    await settle()

    expect(descriptionIds.filter((id) => m.byId(id) !== null)).toEqual([])
    expect(textOf(control())).toBe(T().t('approvals.preview.expandAll'))
  })
})

describe('ApprovalInputPreview — edits, closures and links', () => {
  const editDetail = (value: unknown, before: unknown) => ({
    ...summary,
    permissionKey: 'ticket.update',
    input: { projectId: 'p1', threadId: null, jobId: null, args: { ref: 'KOD-42', description: value, priority: 'HIGH' } },
    details: before === undefined ? null : { ticketBefore: before },
    result: null,
    decisions: [],
  }) as ApprovalRequestDetail

  test('US-005: Compare displays sanitized Markdown for original and proposed description', async () => {
    const m = mount(editDetail('**New** description', { description: '**Old** description', priority: 'MEDIUM' }))
    expect(textOf(m.container)).toContain('Original at request time')
    expect(textOf(m.container)).toContain('Proposed')
    expect(m.container.querySelectorAll('strong').length).toBe(2)
    expect(m.container.querySelector('script')).toBeNull()
    m.unmount()
  })

  test.each(['', null])('US-005: proposed description %p is labelled as a clear operation', (value) => {
    const m = mount(editDetail(value, { description: 'old', priority: 'MEDIUM' }))
    expect(textOf(m.container)).toContain('Clear description')
    m.unmount()
  })

  test('US-005: original null description counts as present historical data', () => {
    const m = mount(editDetail('new', { description: null, priority: 'MEDIUM' }))
    expect(textOf(m.container)).toContain('No description')
    expect(textOf(m.container)).not.toContain('Original values unavailable')
    m.unmount()
  })

  /** One frozen edit whose submitted fields include ones the comparison does not lay out. */
  const editWith = (args: Record<string, unknown>, before: unknown): ApprovalRequestDetail => ({
    ...summary,
    permissionKey: 'ticket.update',
    input: { projectId: 'p1', threadId: null, jobId: null, args: { ref: 'KOD-42', ...args } },
    details: before === undefined ? null : { ticketBefore: before },
    result: null,
    decisions: [],
  })

  test('US-003 AC-9: an edit shows the submitted fields its comparison does not lay out', async () => {
    const m = mount(editWith({ priority: 'HIGH', notify: 'mei', labels: ['ops', 'infra'] }, { priority: 'MEDIUM' }))

    // `notify` and `labels` were frozen with the edit: the review shows them beside it, in their places.
    expect(treeLines(m, 'approval-preview-edit-remainder')).toEqual([
      'notify mei',
      'labels 2 items',
      '[0] ops',
      '[1] infra',
    ])

    // The remainder belongs to the operation, not to one view: switching the comparison keeps it.
    pressByKeyboard(m.byId('approval-preview-view-proposed'))
    await settle()
    expect(treeLines(m, 'approval-preview-edit-remainder')).toEqual([
      'notify mei',
      'labels 2 items',
      '[0] ops',
      '[1] infra',
    ])
    m.unmount()
  })

  test('US-003 AC-9: a closure shows the fields it submitted beside its reference and reason', () => {
    const m = mount({
      ...summary,
      permissionKey: 'ticket.transition.close',
      input: { slug: 'sandbox', ref: 'KOD-42', body: 'Stale duplicate', notify: 'mei' },
      result: null,
      details: null,
      decisions: [],
    })
    expect(textOf(m.byId('approval-preview-closure'))).toContain('Stale duplicate')
    expect(treeLines(m, 'approval-preview-closure-remainder')).toEqual(['notify mei'])
    m.unmount()
  })

  test('US-003 AC-9: link rows keep their own extra fields and the batch keeps its own', () => {
    const m = mount({
      ...summary,
      permissionKey: 'ticket.link.add',
      input: {
        projectId: 'p1',
        threadId: null,
        jobId: null,
        args: {
          links: [
            { ref: 'KOD-42', url: 'https://example.test/pr/1', linkType: 'pr', title: 'The PR' },
            { ref: 'KOD-43', url: 'https://example.test/commit/abc123', commit: 'abc123' },
          ],
          note: 'one batch',
        },
      },
      result: null,
      details: null,
      decisions: [],
    })
    expect(textOf(m.byId('approval-preview-link-1'))).toContain('https://example.test/pr/1')
    expect(treeLines(m, 'approval-preview-link-remainder-1')).toEqual(['title The PR'])
    expect(treeLines(m, 'approval-preview-link-remainder-2')).toEqual(['commit abc123'])
    expect(treeLines(m, 'approval-preview-links-remainder')).toEqual(['note one batch'])
    m.unmount()
  })

  test('US-005: a field keeps its label and its values in one row, with comparison columns only when comparing', async () => {
    const complete = mount(editWith({ description: '**New**', priority: 'HIGH' }, { description: '**Old**', priority: 'MEDIUM' }))

    // Compare with a complete snapshot: label, original and proposed are one row's three cells, and every
    // field row declares the same three tracks — so no label can drift into another field's column.
    expect(columnsOf(complete, 'description')).toBe(3)
    expect(cellsOf(complete, 'description')).toHaveLength(3)
    expect(cellsOf(complete, 'description')[0]).toBe('Description')
    expect(cellsOf(complete, 'description')[1]?.startsWith('Original at request time')).toBe(true)
    expect(cellsOf(complete, 'description')[2]?.startsWith('Proposed')).toBe(true)
    expect(columnsOf(complete, 'priority')).toBe(3)
    complete.unmount()

    // Proposed alone: two cells, two tracks. The value sits beside its own label, not under another's.
    const proposed = mount(editWith({ description: '**New**', priority: 'HIGH' }, { description: '**Old**', priority: 'MEDIUM' }))
    pressByKeyboard(proposed.byId('approval-preview-view-proposed'))
    await settle()
    expect(columnsOf(proposed, 'description')).toBe(2)
    expect(cellsOf(proposed, 'description')).toHaveLength(2)
    expect(cellsOf(proposed, 'description')[0]).toBe('Description')
    expect(cellsOf(proposed, 'description')[1]?.startsWith('Proposed')).toBe(true)
    expect(columnsOf(proposed, 'priority')).toBe(2)
    expect(fieldRow(proposed, 'priority').querySelector('[data-testid="approval-preview-proposed-priority"]')).not.toBeNull()
    proposed.unmount()

    // Original alone: the same two columns, read from the same row.
    const original = mount(editWith({ description: '**New**', priority: 'HIGH' }, { description: '**Old**', priority: 'MEDIUM' }))
    pressByKeyboard(original.byId('approval-preview-view-original'))
    await settle()
    expect(columnsOf(original, 'description')).toBe(2)
    expect(cellsOf(original, 'description')).toHaveLength(2)
    expect(cellsOf(original, 'description')[0]).toBe('Description')
    expect(cellsOf(original, 'description')[1]?.startsWith('Original at request time')).toBe(true)
    original.unmount()

    // No history at all: submitted values only, still one row per field with two columns.
    const unavailable = mount(editWith({ description: '**New**', priority: 'HIGH' }, undefined))
    expect(unavailable.byId('approval-preview-history-unavailable')).not.toBeNull()
    expect(columnsOf(unavailable, 'description')).toBe(2)
    expect(cellsOf(unavailable, 'description')).toHaveLength(2)
    expect(cellsOf(unavailable, 'description')[0]).toBe('Description')
    expect(cellsOf(unavailable, 'description')[1]?.startsWith('Proposed')).toBe(true)
    expect(columnsOf(unavailable, 'priority')).toBe(2)
    unavailable.unmount()
  })
})

describe('ApprovalInputPreview — item navigation', () => {
  const item = (m: Mounted, index: number): HTMLElement | null => m.byId(`approval-preview-item-${index}`)

  test('AC-10: Previous item and Next item focus the adjacent expanded row in view within the review area', async () => {
    // Leg one: row four is opened by hand, then Previous moves to row three.
    const previous = mount(creationDetail(MIXED_BATCH))
    pressByKeyboard(item(previous, 4))
    await settle()
    expect(item(previous, 4)?.getAttribute('aria-expanded')).toBe('true')
    expect(textOf(previous.byId('approval-preview-position'))).toBe('4 of 9')

    scrollCalls.length = 0
    pressByKeyboard(previous.byId('approval-preview-previous'))
    await settle()

    expect(dom.window.document.activeElement).toBe(item(previous, 3))
    expect(item(previous, 3)?.getAttribute('aria-expanded')).toBe('true')
    expect(previous.byId('approval-preview-description-3')).not.toBeNull()
    expect(textOf(previous.byId('approval-preview-position'))).toBe('3 of 9')
    // The item is brought into view inside the review area: that list is the scroll container, and the
    // item — not the page — is what the browser was asked to scroll to (`nearest` keeps the rest still).
    const review = previous.byId('approval-preview-items')
    expect(review?.className).toContain('overflow-y-auto')
    expect(review?.contains(item(previous, 3))).toBe(true)
    expect(scrollCalls.map((call) => call.el)).toEqual([item(previous, 3)])
    expect(scrollCalls[0]?.options).toEqual({ block: 'nearest' })

    // Leg two: from row four again, Next moves to row five.
    const next = mount(creationDetail(MIXED_BATCH))
    pressByKeyboard(item(next, 4))
    await settle()
    scrollCalls.length = 0
    pressByKeyboard(next.byId('approval-preview-next'))
    await settle()

    expect(dom.window.document.activeElement).toBe(item(next, 5))
    expect(item(next, 5)?.getAttribute('aria-expanded')).toBe('true')
    expect(next.byId('approval-preview-description-5')).not.toBeNull()
    expect(scrollCalls.map((call) => call.el)).toEqual([item(next, 5)])
  })

  test('AC-11: each outward navigation control is disabled at its own boundary', async () => {
    const m = mount(creationDetail(MIXED_BATCH))

    // Row one is selected on open: there is nothing before it.
    expect((m.byId('approval-preview-previous') as HTMLButtonElement | null)?.disabled).toBe(true)
    expect((m.byId('approval-preview-next') as HTMLButtonElement | null)?.disabled).toBe(false)

    pressByKeyboard(item(m, 9))
    await settle()

    // The last row is selected: there is nothing after it, and Previous is available again.
    expect((m.byId('approval-preview-next') as HTMLButtonElement | null)?.disabled).toBe(true)
    expect((m.byId('approval-preview-previous') as HTMLButtonElement | null)?.disabled).toBe(false)
    // Even a stray activation of the disabled control cannot move past the end: the boundary is the
    // step itself, not only the `disabled` attribute a browser would honour.
    m.byId('approval-preview-next')?.dispatchEvent(
      new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }),
    )
    await settle()
    expect(textOf(m.byId('approval-preview-position'))).toBe('9 of 9')
    expect(dom.window.document.activeElement).toBe(item(m, 9))
  })
})

describe('ApprovalInputPreview — the labelled tree', () => {
  test('an unrecognized payload renders as a tree with an accessible name', () => {
    const m = mount({ ...summary, permissionKey: 'label.create', input: { name: 'urgent', tags: ['a', 'b'] }, result: null, details: null, decisions: [] })
    const tree = m.byId('approval-preview-tree')
    expect(tree?.getAttribute('aria-label')).toBe('Frozen input fields')
    expect(treeLines(m, 'approval-preview-tree')).toEqual([
      'name urgent',
      'tags 2 items',
      '[0] a',
      '[1] b',
    ])
  })

  test('fields a recognized operation does not use are kept where they appeared', async () => {
    const m = mount({
      ...summary,
      permissionKey: 'ticket.create',
      input: {
        projectId: 'p1',
        threadId: null,
        jobId: null,
        args: { tickets: [{ type: 'TASK', title: 'One', description: 'Body', extra: 'kept' }], note: 'from the wrapper' },
      },
      result: null,
      details: null,
      decisions: [],
    })

    // The wrapper/args leftovers, beside the rows rather than lost.
    expect(treeLines(m, 'approval-preview-remainder')).toEqual(['note from the wrapper'])

    // An item's own leftovers are shown where that item discloses its detail.
    pressByKeyboard(m.byId('approval-preview-item-1'))
    await settle()
    expect(treeLines(m, 'approval-preview-row-remainder-1')).toEqual(['extra kept'])
  })

  describe('#684 flow bundle summary', () => {
    const SHA = '51a23ecc0123456789abcdef0123456789abcdef'
    const bundleDetails = {
      kind: 'flowBundle',
      threadId: 't9',
      totalCostCapUsd: '2.0000',
      repos: [
        { repo: 'nathapp-io/a', feature: 'f4rc-a', specSha: SHA, costCapUsd: '1' },
        { repo: 'nathapp-io/b', feature: 'f4rc-b', specSha: SHA, costCapUsd: '1' },
      ],
    }
    const bundleRequest = (details: Record<string, unknown> | null): ApprovalRequestDetail => ({
      ...summary,
      permissionKey: 'rest:fleet-thread-flow.bundle',
      input: { threadId: 't9', repoId: 'r1', specSha: SHA },
      result: null,
      details,
      decisions: [],
      projectSlug: 'proj',
    })

    test('renders one row per repo, the total and the thread link above the frozen input', () => {
      const m = mount(bundleRequest(bundleDetails))
      expect(m.byId('approval-preview-bundle')).not.toBeNull()
      const rows = m.allId('approval-preview-bundle-repo-0').concat(m.allId('approval-preview-bundle-repo-1'))
      expect(rows.map((row) => [...row.children].map((cell) => cell.textContent?.trim()).join(' '))).toEqual([
        'nathapp-io/a feat/f4rc-a 51a23ecc0123 Cap $1.00',
        'nathapp-io/b feat/f4rc-b 51a23ecc0123 Cap $1.00',
      ])
      expect(m.byId('approval-preview-bundle-total')?.textContent).toContain('Total cap $2.00')
      expect(m.byId('approval-preview-bundle-thread')?.getAttribute('to') ?? m.byId('approval-preview-bundle-thread')?.getAttribute('href')).toBe('/proj/threads/t9')
      // The frozen input stays below the summary.
      expect(m.byId('approval-preview-tree')).not.toBeNull()
      const root = m.byId('approval-preview') as HTMLElement
      expect(root.firstElementChild?.getAttribute('data-testid')).toBe('approval-preview-bundle')
    })

    test('A-M1: shows the reviewer and supervisor roles, and omits the line for an older request without them', () => {
      const withRoles = mount(bundleRequest({ ...bundleDetails, roles: { reviewer: 'acp:claude', supervisor: 'native:fast' } }))
      expect(withRoles.byId('approval-preview-bundle-roles')?.textContent?.trim()).toBe('Reviewer acp:claude, supervisor native:fast')
      expect(mount(bundleRequest(bundleDetails)).byId('approval-preview-bundle-roles')).toBeNull()
    })

    test('omits the thread link when the request has no project slug', () => {
      const m = mount({ ...bundleRequest(bundleDetails), projectSlug: null })
      expect(m.byId('approval-preview-bundle')).not.toBeNull()
      expect(m.byId('approval-preview-bundle-thread')).toBeNull()
    })

    test.each([
      ['no details', null],
      ['another kind', { ...bundleDetails, kind: 'other' }],
      ['malformed repos', { ...bundleDetails, repos: [{ repo: 'a/b' }] }],
    ])('shows no summary for %s', (_name, details) => {
      const m = mount(bundleRequest(details))
      expect(m.byId('approval-preview-bundle')).toBeNull()
      expect(m.byId('approval-preview-tree')).not.toBeNull()
    })
  })
})
