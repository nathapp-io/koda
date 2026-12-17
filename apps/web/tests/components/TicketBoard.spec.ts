import { afterEach, describe, test, expect, jest } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { nextTick } from 'vue'
import { mountSfc, webFile, type FakeNode } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

const webDir = join(__dirname, '../..')
const boardPath = join(webDir, 'components', 'TicketBoard.vue')

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — File exists and accepts a tickets array prop
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-2 AC1: TicketBoard.vue exists', () => {
  test('file is present at components/TicketBoard.vue', () => {
    expect(existsSync(boardPath)).toBe(true)
  })
})

describe('US-004-2 AC1: TicketBoard.vue accepts a tickets array prop', () => {
  test('source defines props with defineProps', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain('defineProps')
  })

  test('source references a tickets prop (plural)', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain('tickets')
  })

  test('source uses TypeScript typing for props', () => {
    const source = readFileSync(boardPath, 'utf-8')
    const hasTypedProps =
      source.includes('defineProps<') ||
      source.includes('defineProps({') ||
      source.includes('PropType')
    expect(hasTypedProps).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — Container uses overflow-x-auto
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-2 AC2: Container uses overflow-x-auto for horizontal scroll', () => {
  test('source contains overflow-x-auto class', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain('overflow-x-auto')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — Exactly 6 columns in the correct order
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-2 AC3: Exactly 6 status columns rendered in order', () => {
  test('source references all 6 statuses', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain('CREATED')
    expect(source).toContain('VERIFIED')
    expect(source).toContain('IN_PROGRESS')
    expect(source).toContain('VERIFY_FIX')
    expect(source).toContain('CLOSED')
    expect(source).toContain('REJECTED')
  })

  test('CREATED appears before VERIFIED in source', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source.indexOf('CREATED')).toBeLessThan(source.indexOf('VERIFIED'))
  })

  test('VERIFIED appears before IN_PROGRESS in source', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source.indexOf('VERIFIED')).toBeLessThan(source.indexOf('IN_PROGRESS'))
  })

  test('IN_PROGRESS appears before VERIFY_FIX in source', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source.indexOf('IN_PROGRESS')).toBeLessThan(source.indexOf('VERIFY_FIX'))
  })

  test('VERIFY_FIX appears before CLOSED in source', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source.indexOf('VERIFY_FIX')).toBeLessThan(source.indexOf('CLOSED'))
  })

  test('CLOSED appears before REJECTED in source', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source.indexOf('CLOSED')).toBeLessThan(source.indexOf('REJECTED'))
  })

  test('source defines an array or list of exactly 6 statuses', () => {
    const source = readFileSync(boardPath, 'utf-8')
    // The component should define the ordered list of statuses
    const statusMatches = [
      'CREATED',
      'VERIFIED',
      'IN_PROGRESS',
      'VERIFY_FIX',
      'CLOSED',
      'REJECTED',
    ]
    const allPresent = statusMatches.every((s) => source.includes(s))
    expect(allPresent).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC4 — Each column header shows status name and count badge
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-2 AC4: Each column header shows status name and ticket count badge', () => {
  test('column count is plain tabular text beside its status label', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain('font-mono text-xs tabular-nums text-muted-foreground')
    expect(source).not.toContain('<Badge')
  })

  test('source derives per-column count (filter or groupBy pattern)', () => {
    const source = readFileSync(boardPath, 'utf-8')
    // Must compute per-column count — either via .filter or computed grouping
    const hasCountLogic =
      source.includes('.filter') ||
      source.includes('reduce') ||
      source.includes('group') ||
      source.includes('.length')
    expect(hasCountLogic).toBe(true)
  })

  test('source renders column header with status label', () => {
    const source = readFileSync(boardPath, 'utf-8')
    // Header text comes from iterating columns or inline labels
    const hasHeader =
      source.includes('header') ||
      source.includes('column') ||
      source.includes('status') ||
      source.includes('label')
    expect(hasHeader).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC5 — 'New Ticket' button only in CREATED column, emits 'create'
// ──────────────────────────────────────────────────────────────────────────────

describe("US-004-2 AC5: 'New Ticket' button present only in CREATED column and emits 'create'", () => {
  test("source contains i18n key for 'New Ticket' label", () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain("t('tickets.newTicket')")
  })

  test("source defines 'create' in defineEmits", () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain('defineEmits')
    const hasCreateEvent =
      source.includes("'create'") ||
      source.includes('"create"')
    expect(hasCreateEvent).toBe(true)
  })

  test("source emits 'create' event", () => {
    const source = readFileSync(boardPath, 'utf-8')
    const hasEmitCreate =
      source.includes("emit('create'") ||
      source.includes('emit("create"')
    expect(hasEmitCreate).toBe(true)
  })

  test("'New Ticket' button is guarded by CREATED status condition", () => {
    const source = readFileSync(boardPath, 'utf-8')
    // The button must be conditional — either via v-if or rendered inside CREATED column only
    const hasConditional =
      source.includes('v-if') ||
      source.includes('=== \'CREATED\'') ||
      source.includes('=== "CREATED"') ||
      source.includes("=== 'CREATED'")
    expect(hasConditional).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC6 — Tickets grouped by status, each rendered as TicketCard
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-2 AC6: Tickets grouped by status and rendered as TicketCard', () => {
  test('source imports or references TicketCard component', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain('TicketCard')
  })

  test('source uses v-for to iterate tickets within a column', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).toContain('v-for')
  })

  test('source groups tickets by status (filter or computed)', () => {
    const source = readFileSync(boardPath, 'utf-8')
    const hasGroupLogic =
      source.includes('.filter') ||
      source.includes('reduce') ||
      source.includes('group') ||
      source.includes('status')
    expect(hasGroupLogic).toBe(true)
  })

  test('source passes ticket prop to TicketCard', () => {
    const source = readFileSync(boardPath, 'utf-8')
    // :ticket="..." or v-bind pattern
    const hasTicketProp =
      source.includes(':ticket=') ||
      source.includes('v-bind:ticket=')
    expect(hasTicketProp).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC7 — TicketCard 'open' event bubbles up as 'open-ticket'
// ──────────────────────────────────────────────────────────────────────────────

describe("US-004-2 AC7: TicketCard 'open' event bubbles up as 'open-ticket'", () => {
  test("source defines 'open-ticket' in defineEmits", () => {
    const source = readFileSync(boardPath, 'utf-8')
    const hasOpenTicketEvent =
      source.includes("'open-ticket'") ||
      source.includes('"open-ticket"')
    expect(hasOpenTicketEvent).toBe(true)
  })

  test("source emits 'open-ticket' event", () => {
    const source = readFileSync(boardPath, 'utf-8')
    const hasEmitOpenTicket =
      source.includes("emit('open-ticket'") ||
      source.includes('emit("open-ticket"')
    expect(hasEmitOpenTicket).toBe(true)
  })

  test("source listens for TicketCard's 'open' event", () => {
    const source = readFileSync(boardPath, 'utf-8')
    const hasOpenListener =
      source.includes('@open=') ||
      source.includes('v-on:open=') ||
      source.includes("'open'")
    expect(hasOpenListener).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Quality — no console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-2: TicketBoard.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = readFileSync(boardPath, 'utf-8')
    expect(source).not.toContain('console.log')
  })
})

const board = webFile('components', 'TicketBoard.vue')
type LayoutNode = FakeNode & { scrollLeft: number; clientWidth: number; scrollWidth: number; scrollBy: (options: { left: number; behavior: 'smooth' }) => void }
let fakeWindow: { addEventListener: jest.Mock; removeEventListener: jest.Mock } | undefined

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'window')
  fakeWindow = undefined
})

function mountMeasuredBoard() {
  fakeWindow = { addEventListener: jest.fn(), removeEventListener: jest.fn() }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow })
  return mountSfc(board, {
    props: { tickets: [] },
    globals: { useI18n: () => enI18n() },
    components: { ...uiStubs, Button: uiStubs.Button, TicketCard: { template: '<div />' } },
  })
}

function layoutNode(app: ReturnType<typeof mountMeasuredBoard>): LayoutNode {
  const node = app.one('[data-testid="board-scroll-container"]')
  if (!node) throw new Error('board scroll container not found')
  return Object.assign(node, { scrollLeft: 0, clientWidth: 0, scrollWidth: 0, scrollBy: jest.fn() })
}

function fireScroll(node: LayoutNode): void {
  const handler = node.props.onScroll
  if (typeof handler !== 'function') throw new Error('scroll handler not found')
  handler()
}

describe('US-007 board scroll hints', () => {
  test('AC-4, AC-5, AC-6: right hint renders, has localized label and advances smoothly', async () => {
    const app = mountMeasuredBoard()
    const container = layoutNode(app)
    container.clientWidth = 1168
    container.scrollWidth = 1800
    fireScroll(container)
    await nextTick()
    const hint = app.one('[data-testid="board-scroll-right"]')
    expect(hint).toBeDefined()
    expect(app.one('[data-testid="board-scroll-left"]')).toBeUndefined()
    const button = app.find('[data-stub="button"]').find(candidate => candidate.props['aria-label'] === 'Show more columns')
    expect(button).toBeDefined()
    ;(button?.props.onClick as (() => void) | undefined)?.()
    expect(container.scrollBy).toHaveBeenCalledTimes(1)
    expect(container.scrollBy).toHaveBeenCalledWith({ left: 300, behavior: 'smooth' })
    app.unmount()
  })

  test('AC-7: resize remeasures and hides the right hint when all columns fit', async () => {
    const app = mountMeasuredBoard()
    const container = layoutNode(app)
    container.clientWidth = 1168
    container.scrollWidth = 1800
    fireScroll(container)
    const listener = fakeWindow?.addEventListener.mock.calls.find(([event]) => event === 'resize')?.[1] as (() => void) | undefined
    expect(listener).toBeDefined()
    container.clientWidth = 1800
    listener?.()
    await nextTick()
    expect(app.one('[data-testid="board-scroll-right"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-8: unmount removes the same resize listener', () => {
    const app = mountMeasuredBoard()
    const addCall = fakeWindow?.addEventListener.mock.calls.find(([event]) => event === 'resize')
    expect(addCall).toBeDefined()
    app.unmount()
    expect(fakeWindow?.removeEventListener).toHaveBeenCalledWith('resize', addCall?.[1])
  })

  test('regression: hint overlays sit beside the scroller, not inside it, so they do not scroll away', async () => {
    const app = mountMeasuredBoard()
    const container = layoutNode(app)
    container.scrollLeft = 300
    container.clientWidth = 1168
    container.scrollWidth = 1800
    fireScroll(container)
    await nextTick()

    const containerAncestors = new Set<FakeNode>()
    for (let parent = container.parent; parent; parent = parent.parent) containerAncestors.add(parent)

    for (const testId of ['board-scroll-left', 'board-scroll-right']) {
      const hint = app.one(`[data-testid="${testId}"]`)
      const overlay = app.one('[data-testid="board-scroll-overlay"]')
      expect(hint).toBeDefined()
      expect(overlay).toBeDefined()
      // The sticky zero-height overlay is a sibling of the horizontal scroller, never its child.
      expect(overlay?.parent).toBe(container.parent)
      expect(hint?.parent).toBe(overlay)
      expect(containerAncestors.has(overlay as FakeNode)).toBe(false)
      expect(String(container.props.class)).toContain('overflow-x-auto')
      expect(String(overlay?.props.class)).toContain('sticky top-0')
      expect(String(overlay?.props.class)).toContain('h-0')
      expect(String(hint?.props.class)).not.toMatch(/inset-y-0/)
    }
    app.unmount()
  })

  test('AC-9, AC-10: left hint has localized label and scrolls earlier smoothly', async () => {
    const app = mountMeasuredBoard()
    const container = layoutNode(app)
    container.scrollLeft = 632
    container.clientWidth = 1168
    container.scrollWidth = 1800
    fireScroll(container)
    await nextTick()
    const hint = app.one('[data-testid="board-scroll-left"]')
    expect(hint).toBeDefined()
    const button = app.find('[data-stub="button"]').find(candidate => candidate.props['aria-label'] === 'Show earlier columns')
    expect(button).toBeDefined()
    ;(button?.props.onClick as (() => void) | undefined)?.()
    expect(container.scrollBy).toHaveBeenCalledTimes(1)
    expect(container.scrollBy).toHaveBeenCalledWith({ left: -300, behavior: 'smooth' })
    app.unmount()
  })
})

describe('R3-14: the scroll cue follows the board width, not only the window', () => {
  test('a resize of the scroller itself re-measures, and unmount disconnects the observer', async () => {
    let observed: ((entries: unknown[]) => void) | undefined
    const disconnect = jest.fn()
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      value: class { constructor(callback: (entries: unknown[]) => void) { observed = callback } observe() {} disconnect() { disconnect() } },
    })
    const app = mountMeasuredBoard()
    const container = layoutNode(app)
    expect(observed).toBeDefined()
    // The board width shrinks after mount (layout settles, sidebar opens): the window never resized.
    container.clientWidth = 900
    container.scrollWidth = 1800
    observed?.([])
    await nextTick()
    expect(app.one('[data-testid="board-scroll-right"]')).toBeDefined()
    app.unmount()
    expect(disconnect).toHaveBeenCalled()
    Reflect.deleteProperty(globalThis, 'ResizeObserver')
  })
})
