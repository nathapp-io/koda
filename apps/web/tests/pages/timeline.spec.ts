import { describe, test, expect, jest } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const webDir = join(__dirname, '../..')
const pagePath = join(webDir, 'pages', '[project]', 'timeline.vue')
const composablePath = join(webDir, 'composables', 'useTimelineEvents.ts')
const enLocalePath = join(webDir, 'i18n', 'locales', 'en.json')
const zhLocalePath = join(webDir, 'i18n', 'locales', 'zh.json')

// ──────────────────────────────────────────────────────────────────────────────
// File existence
// ──────────────────────────────────────────────────────────────────────────────

describe('US-Timeline: pages/[project]/timeline.vue exists', () => {
  test('file is present at pages/[project]/timeline.vue', () => {
    expect(existsSync(pagePath)).toBe(true)
  })

  test('useTimelineEvents composable is extracted at composables/useTimelineEvents.ts', () => {
    // The page delegates data access to a composable that the suite can
    // exercise behaviorally (see tests/composables/useTimelineEvents.spec.ts).
    expect(existsSync(composablePath)).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC1/AC2 — Mount-time fetch + page pattern.
// The actual $api.get call is exercised behaviorally in tests/composables/
// useTimelineEvents.spec.ts (AC2/AC5/AC6/AC7/AC8). These source assertions
// confirm the page is wired to the composable and triggers the fetch on mount.
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC1: page pattern + composable delegation', () => {
  test('source declares default layout via definePageMeta', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/definePageMeta\s*\(\s*\{[^}]*layout\s*:\s*['"]default['"]/)
  })

  test('source delegates data access to useTimelineEvents', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toContain('useTimelineEvents')
  })

  test('source uses useI18n composable', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toContain('useI18n')
  })

  test('source uses useAppToast', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toContain('useAppToast')
  })

  test('source imports extractApiError from ~/composables/useApi', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/import\s*\{[^}]*extractApiError[^}]*\}\s*from\s*['"]~?\/composables\/useApi['"]/)
  })

  test('source reads project slug from route.params.project', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/route\.params\.project|\bparams\.project\b/)
  })

  test('source triggers the initial fetch on mount (onMounted invokes the loadEvents wrapper)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // The page must wire an onMounted hook that triggers loading.
    // Extract the onMounted callback body and verify it contains a call
    // that chains through withToastError -> loadEvents.
    const onMountedMatch = source.match(/\bonMounted\s*\([\s\S]{0,400}\)/)
    expect(onMountedMatch).not.toBeNull()
    const mountedBlock = onMountedMatch?.[0] ?? ''

    // Must contain one of the wrapper functions that ultimately calls loadEvents
    const triggersLoad =
      /\b(loadAndToast|loadEvents|withToastError\s*\(\s*loadEvents)/.test(mountedBlock)
    expect(triggersLoad).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — pending → loading indicator, hides the table
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC3: shows loading indicator when pending', () => {
  test('source has v-if guard referencing isLoading', () => {
    const source = readFileSync(pagePath, 'utf-8')
    const hasPendingGuard =
      /v-if=["']pending["']/.test(source) ||
      /v-if=["']isLoading["']/.test(source) ||
      /v-if=["'][^"']*isLoading[^"']*["']/.test(source)
    expect(hasPendingGuard).toBe(true)
  })

  test('source renders LoadingState component while isLoading', () => {
    const source = readFileSync(pagePath, 'utf-8')
    const hasLoadingText =
      source.includes("t('common.loading')") ||
      source.includes('t("common.loading")') ||
      source.includes('<LoadingState') ||
      source.includes('<loading-state') ||
      source.includes('LoadingState')
    expect(hasLoadingText).toBe(true)
  })

  test('event table is hidden while pending (no row rendering until data ready)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    const hasVFor = /v-for=.*in (events|timeline|items)/.test(source)
    const hasPendingGuard =
      /v-if=["']pending["']/.test(source) ||
      /v-if=["'][^"']*isLoading[^"']*["']/.test(source)
    expect(hasVFor && hasPendingGuard).toBe(true)
  })

  test('event table appears AFTER the loading indicator in the template (chain)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // The LoadingState block must come before the event table block so
    // that v-if="isLoading" controls visibility precedence.
    const loadingIdx = source.indexOf('LoadingState')
    const tableIdx = source.indexOf('<table')
    expect(loadingIdx).toBeGreaterThan(-1)
    expect(tableIdx).toBeGreaterThan(-1)
    expect(loadingIdx).toBeLessThan(tableIdx)
  })

  test('event table is wrapped in v-else (exclusivity with the loading branch)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // The block containing the <table> must be guarded by v-if/v-else-if/v-else,
    // and the immediately preceding sibling must be the loading block.
    const tableIdx = source.indexOf('<table')
    // The wrapper <div v-else ...> wrapping the table block:
    const vElseBeforeTable = /v-else(?!\s*-if)/.test(source.slice(Math.max(0, tableIdx - 400), tableIdx))
    expect(vElseBeforeTable).toBe(true)
  })

  test('template uses Complete v-if/v-else-if/v-else chain: isLoading -> error -> empty -> table', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // Extract the template section
    const templateStart = source.indexOf('<template>')
    const templateEnd = source.indexOf('</template>', templateStart)
    const template = source.slice(templateStart, templateEnd)

    // Assertions that each guard appears in order (maintaining exclusivity)
    const loadingGuardMatch = template.match(/v-if=["']isLoading["']/)
    const errorGuardMatch = template.match(/v-else-if=["']error["']/)
    const emptyGuardMatch = template.match(/v-else-if=["']events\.length\s*===\s*0["']/)
    const tableGuardMatch = template.match(/v-else(?!\s*-if)/)

    expect(loadingGuardMatch).not.toBeNull()
    expect(errorGuardMatch).not.toBeNull()
    expect(emptyGuardMatch).not.toBeNull()
    expect(tableGuardMatch).not.toBeNull()

    // Verify ordering: loading -> error -> empty -> table
    // Error must come BEFORE empty so a failed request doesn't render the
    // empty-state copy (which would otherwise hide the error condition).
    const loadingIdx = loadingGuardMatch?.index ?? -1
    const errorIdx = errorGuardMatch?.index ?? -1
    const emptyIdx = emptyGuardMatch?.index ?? -1
    const tableIdx = tableGuardMatch?.index ?? -1
    expect(loadingIdx).toBeGreaterThan(-1)
    expect(errorIdx).toBeGreaterThan(-1)
    expect(emptyIdx).toBeGreaterThan(-1)
    expect(tableIdx).toBeGreaterThan(-1)
    expect(loadingIdx).toBeLessThan(errorIdx)
    expect(errorIdx).toBeLessThan(emptyIdx)
    expect(emptyIdx).toBeLessThan(tableIdx)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC4 — empty response → empty-state message instead of the table
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC4: empty response shows empty-state message', () => {
  test('source renders an empty state when events.length === 0', () => {
    const source = readFileSync(pagePath, 'utf-8')
    const hasEmptyGuard =
      source.includes('events.length === 0') ||
      source.includes('events.length===0') ||
      source.includes('!events.length') ||
      source.includes("t('timeline.empty')") ||
      source.includes('t("timeline.empty")')
    expect(hasEmptyGuard).toBe(true)
  })

  test('source uses an i18n key for the empty state', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/t\(['"]timeline\.empty['"]\)/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC5 — error path: source uses extractApiError + toast.error in the page's
//        wrapper. The composable's error behavior is exercised behaviorally
//        in tests/composables/useTimelineEvents.spec.ts.
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC5: page-level error wrapper uses extractApiError and toast', () => {
  test('source imports extractApiError', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/import\s*\{[^}]*extractApiError[^}]*\}/)
  })

  test('source calls toast.error with extractApiError', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/toast\.error\(\s*extractApiError\(/)
  })

  test('source wraps loadEvents/loadMore calls in a try/catch wrapper so errors reach toast', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // The page has a helper that catches errors from the composable (verified
    // behaviorally in tests/composables/useTimelineEvents.spec.ts) and feeds
    // them to extractApiError + toast.error. Either pattern is acceptable:
    //   1) try/catch directly around loadEvents/loadMore, OR
    //   2) a wrapper helper (e.g. withToastError) called from each handler.
    const inlineTryCatch = /\btry\s*\{[\s\S]{0,400}\b(load|apply)[A-Z]?[\s\S]{0,400}\bcatch\b[\s\S]{0,400}extractApiError/.test(source)
    const hasWrapperCalledWith = /\bwithToast[A-Za-z]*\s*\(/.test(source)
      && /extractApiError/.test(source)
      && /loadEvents|loadMore|applyFilters/.test(source)
    // Also verify that loadEvents, applyFilters, and loadMore are each passed through the wrapper
    const loadAndToastWired = /loadAndToast\b/.test(source) && /withToastError\s*\(\s*loadEvents\s*\)/.test(source)
    const applyAndToastWired = /applyAndToast\b/.test(source) && /withToastError\s*\(\s*applyFilters\s*\)/.test(source)
    const loadMoreAndToastWired = /loadMoreAndToast\b/.test(source) && /withToastError\s*\(\s*loadMore\s*\)/.test(source)
    expect(inlineTryCatch || (hasWrapperCalledWith && loadAndToastWired && applyAndToastWired && loadMoreAndToastWired)).toBe(true)
  })

  test('composable re-throws so the page wrapper receives the error', () => {
    // Cross-reference the composable source: loadEvents / loadMore / applyFilters
    // must re-throw errors, otherwise the page-level try/catch never sees them.
    const composableSource = readFileSync(composablePath, 'utf-8')
    const rethrows =
      /catch\s*\([^)]*\)\s*\{[\s\S]{0,200}throw\s+/.test(composableSource)
    expect(rethrows).toBe(true)
  })

  test('event table rendering is hidden when error is non-null (no rows on error)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // The template must have a `v-if="error"` (or v-else-if) branch BEFORE
    // the event table block, so a failed load shows nothing.
    const errorGuardIdx = source.search(/v-else-if=["']error["']/)
    const tableIdx = source.indexOf('<table')
    expect(errorGuardIdx).toBeGreaterThan(-1)
    expect(tableIdx).toBeGreaterThan(errorGuardIdx)

    // The error div itself must NOT render any event rows (no v-for inside it)
    const errorDivStart = errorGuardIdx
    const nextVGuardIdx = source.indexOf('v-else', errorDivStart)
    const errorBlock = source.slice(errorDivStart, nextVGuardIdx !== -1 ? nextVGuardIdx : undefined)
    // Error block should be self-closing or empty — it should not contain a v-for over events
    expect(errorBlock).not.toMatch(/v-for\s*=\s*['"]event\s+in\s+events['"]/)
    expect(errorBlock).not.toMatch(/event\.eventType/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC6 — Filter UI: page drives the composable's eventTypeFilter from a select
//        that calls applyFilters on change. The actual $api.get behavior
//        with eventTypes is exercised behaviorally in useTimelineEvents.spec.ts.
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC6: event-type filter UI re-invokes loadEvents', () => {
  test('source contains an event-type select bound to the composable filter', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/v-model=["']eventTypeFilter["']/)
  })

  test('page re-invokes loadEvents when the filter changes', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // The select @change handler must call applyFilters or loadEvents.
    const reInvokes =
      /@change=[\s\S]{0,40}(apply[A-Za-z]*|loadEvents)/.test(source)
    expect(reInvokes).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC7 — Date filters: page drives fromFilter / toFilter on `<Input type="date">`
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC7: from/to date filter UI re-invokes loadEvents', () => {
  test('source binds from / to inputs and re-invokes loadEvents on change', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/v-model=["']fromFilter["']/)
    expect(source).toMatch(/v-model=["']toFilter["']/)
    const reInvokesOnChange = /@change=[\s\S]{0,40}(apply[A-Za-z]*|loadEvents)/.test(source)
    expect(reInvokesOnChange).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC8 — pagination: load more button wired to loadMore.
//        The actual cursor/append behavior is exercised behaviorally in
//        useTimelineEvents.spec.ts.
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC8: load more button wired to loadMore', () => {
  test('source has a load more button', () => {
    const source = readFileSync(pagePath, 'utf-8')
    const hasLoadMore =
      source.includes('loadMore') ||
      source.includes('load more') ||
      source.includes('Load More') ||
      source.includes('timeline.loadMore') ||
      source.includes("t('timeline.loadMore')")
    expect(hasLoadMore).toBe(true)
  })

  test('load more button is only shown when there is a next cursor (hasMore)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/v-if=["']hasMore["']/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC9 — Renders the eventType, actorId, and action per row (template)
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC9: each row renders eventType, actorId, action', () => {
  test('the v-for body interpolates {{ event.eventType }} (binds the data field)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // The composable returns events with field eventType; the template must
    // explicitly bind that field via interpolation (not just mention the name).
    expect(source).toMatch(/\{\{[^}]*event\.eventType[^}]*\}\}/)
  })

  test('the v-for body interpolates actorName(event) for the actor cell', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/\{\{[^}]*actorName\(event\)[^}]*\}\}/)
  })

  test('the v-for action cell uses the readable action label and keeps the raw action as its tooltip', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/\{\{\s*actionLabel\(event\)\s*\}\}/)
    expect(source).toContain(':title="event.action"')
  })

  test('eventType, actorId, action bindings are inside the v-for loop body', () => {
    const source = readFileSync(pagePath, 'utf-8')
    // Find the v-for that iterates over `events` (not the EVENT_TYPES <option>
    // loop, which is a UI constant).
    const eventsVFor = source.match(/v-for=["']event in events["']/)
    expect(eventsVFor).not.toBeNull()
    const vForIdx = (eventsVFor?.index ?? -1) as number
    // Walk back to the start of the containing <tr ... v-for=...> element
    const trStart = source.lastIndexOf('<tr', vForIdx)
    const trEnd = source.indexOf('</tr>', vForIdx)
    expect(trStart).toBeGreaterThan(-1)
    expect(trEnd).toBeGreaterThan(trStart)
    const rowBody = source.slice(trStart, trEnd)
    expect(rowBody).toMatch(/\{\{[^}]*event\.eventType[^}]*\}\}/)
    expect(rowBody).toMatch(/\{\{[^}]*actorName\(event\)[^}]*\}\}/)
    expect(rowBody).toMatch(/\{\{\s*actionLabel\(event\)\s*\}\}/)
    expect(rowBody).toContain(':title="event.action"')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// i18n — navigation label and per-page strings present in BOTH locales
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline i18n: en.json has nav.timeline and timeline.* keys', () => {
  test('en.json parses without error', () => {
    const raw = readFileSync(enLocalePath, 'utf-8')
    expect(() => JSON.parse(raw)).not.toThrow()
  })

  test('en.json has nav.timeline', () => {
    const en = JSON.parse(readFileSync(enLocalePath, 'utf-8'))
    expect(en.nav?.timeline).toBeDefined()
    expect(typeof en.nav.timeline).toBe('string')
    expect(en.nav.timeline.length).toBeGreaterThan(0)
  })

  test('en.json has timeline.empty', () => {
    const en = JSON.parse(readFileSync(enLocalePath, 'utf-8'))
    expect(en.timeline?.empty).toBeDefined()
    expect(typeof en.timeline.empty).toBe('string')
  })

  test('en.json has timeline.loadMore', () => {
    const en = JSON.parse(readFileSync(enLocalePath, 'utf-8'))
    expect(en.timeline?.loadMore).toBeDefined()
    expect(typeof en.timeline.loadMore).toBe('string')
  })
})

describe('Timeline i18n: zh.json has nav.timeline and timeline.* keys (parity)', () => {
  test('zh.json parses without error', () => {
    const raw = readFileSync(zhLocalePath, 'utf-8')
    expect(() => JSON.parse(raw)).not.toThrow()
  })

  test('zh.json has nav.timeline', () => {
    const zh = JSON.parse(readFileSync(zhLocalePath, 'utf-8'))
    expect(zh.nav?.timeline).toBeDefined()
    expect(typeof zh.nav.timeline).toBe('string')
    expect(zh.nav.timeline.length).toBeGreaterThan(0)
  })

  test('zh.json has timeline.empty', () => {
    const zh = JSON.parse(readFileSync(zhLocalePath, 'utf-8'))
    expect(zh.timeline?.empty).toBeDefined()
    expect(typeof zh.timeline.empty).toBe('string')
  })

  test('zh.json has timeline.loadMore', () => {
    const zh = JSON.parse(readFileSync(zhLocalePath, 'utf-8'))
    expect(zh.timeline?.loadMore).toBeDefined()
    expect(typeof zh.timeline.loadMore).toBe('string')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// No console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline: pages/[project]/timeline.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).not.toContain('console.log')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Behavioral SSR tests — mount the page component with stubbed $api.get and
// verify the rendered HTML matches expected output for each acceptance criterion.
// Uses vue/dist/vue.cjs.js (full build with template compiler) so renderToString
// works in Node without a browser DOM.
// ──────────────────────────────────────────────────────────────────────────────

const VueFull = require('vue/dist/vue.cjs.js')
const { renderToString, ssrRenderSlot } = require('vue/server-renderer')

function extractTemplateSfc(sfcSource: string): string {
  const m = sfcSource.match(/<template>([\s\S]*)<\/template>/)
  if (!m) throw new Error('No template found in SFC source')
  return m[1]
}

function stubDiv(tag: string): VueFull.Component {
  const { h } = VueFull
  return {
    name: `Stub${tag}`,
    // Pass through children and all props as data attributes
    render() {
      const slots = this.$slots.default?.()
      const attrs: Record<string, unknown> = {}
      for (const key of Object.keys(this.$attrs ?? {})) {
        const val = (this.$attrs as Record<string, unknown>)?.[key]
        if (val !== undefined) attrs[`data-${key}`] = val
      }
      return h('div', { ...attrs, class: 'stub' }, slots)
    },
  }
}

/**
 * FilterBar pass-through stub. Unlike a client-render stub, it renders the slot
 * through ssrRenderSlot so slot content goes down the compiler-ssr path — that
 * is what keeps v-model-on-select emitting `selected` attributes in SSR.
 */
function stubFilterBar(): VueFull.Component {
  return {
    name: 'StubFilterBar',
    ssrRender(
      _ctx: { $slots: Record<string, unknown> },
      push: (s: string) => void,
      parent: unknown,
    ) {
      push('<div class="stub">')
      ssrRenderSlot(_ctx.$slots, 'default', {}, null, push, parent)
      push('</div>')
    },
  }
}

function createRenderContext(overrides: Record<string, unknown> = {}) {
  const { ref } = VueFull

  const ctx = {
    // i18n
    t: (key: string) => key,

    // Toast
    toast: { error: jest.fn(), success: jest.fn() },

    // Timeline composable defaults
    events: ref<TimelineEvent[]>([]),
    isLoading: ref(false),
    error: ref<unknown>(null),
    hasMore: ref(false),
    eventTypeFilter: ref(''),
    fromFilter: ref(''),
    toFilter: ref(''),
    loadEvents: jest.fn(),
    applyFilters: jest.fn(),
    loadMore: jest.fn(),

    // Helper wrappers
    loadAndToast: jest.fn().mockResolvedValue(undefined),
    applyAndToast: jest.fn().mockResolvedValue(undefined),
    loadMoreAndToast: jest.fn().mockResolvedValue(undefined),

    // Readable Timeline labels
    eventTypeLabel: (code: string) => code,
    actorName: (event: TimelineEvent) => event.actorId,
    actionLabel: (event: TimelineEvent) => event.statusChange ? `timeline.statusChange ${event.statusChange.from} ${event.statusChange.to}` : event.action,
    humanizeCode: (code: string) => code,

    // Utility
    formatDate: (d: string) => d,
    EVENT_TYPES: ['', 'ticket_event', 'agent_event', 'decision_event'],

    ...overrides,
  }

  return ctx
}

interface TimelineEvent {
  id: string
  eventType: string
  actorId: string
  action: string
  createdAt: string
  actorName: string | null
  ticketRef: string | null
  ticketTitle: string | null
  statusChange: { from: string; to: string } | null
}

// ──────────────────────────────────────────────────────────────────────────────

describe('Timeline AC1/AC3/AC4/AC5 (Behavioral SSR): page renders correctly with stubbed data', () => {
  let pageTemplate: string

  beforeAll(() => {
    pageTemplate = extractTemplateSfc(readFileSync(pagePath, 'utf-8'))
  })

  test('AC1: renders one <tr> per event showing eventType, actorId, and action columns', async () => {
    const ctx = createRenderContext({
      events: VueFull.ref([
        { id: 'e1', eventType: 'ticket_event', actorId: 'user-1', action: 'created ticket #42', createdAt: '2026-01-01T00:00:00Z', actorName: null, ticketRef: null, ticketTitle: null, statusChange: null },
        { id: 'e2', eventType: 'agent_event', actorId: 'agent-7', action: 'paused', createdAt: '2026-01-02T00:00:00Z', actorName: null, ticketRef: null, ticketTitle: null, statusChange: null },
        { id: 'e3', eventType: 'decision_event', actorId: 'admin', action: 'approved', createdAt: '2026-01-03T00:00:00Z', actorName: null, ticketRef: null, ticketTitle: null, statusChange: null },
      ]),
      isLoading: VueFull.ref(false),
      error: VueFull.ref(null),
    })

    const app = VueFull.createSSRApp({
      template: pageTemplate,
      setup: () => ctx,
      components: {
        PageHeader: stubDiv('PageHeader'),
        FilterBar: stubFilterBar(),
        LoadingState: stubDiv('LoadingState'),
        Input: stubDiv('Input'),
        Button: stubDiv('Button'),
      },
      directives: { model: {} }, // stub v-model for SSR
    })

    const html = await renderToString(app)

    // Verify one <tr> per event (3 events = 3 <tr> elements in <tbody>)
    const tbodyMatch = html.match(/<tbody[^>]*>([\s\S]*)<\/tbody>/)
    expect(tbodyMatch).not.toBeNull()
    const tbodyContent = tbodyMatch?.[1] ?? ''
    const rows = (tbodyContent.match(/<tr\b/g) || [])
    expect(rows).toHaveLength(3)

    // Verify each event's fields appear in the HTML
    expect(html).toContain('ticket_event')
    expect(html).toContain('user-1')
    expect(html).toContain('created ticket #42')
    expect(html).toContain('agent_event')
    expect(html).toContain('agent-7')
    expect(html).toContain('paused')
    expect(html).toContain('decision_event')
    expect(html).toContain('admin')
    expect(html).toContain('approved')
  })

  test('AC3: shows loading indicator and does NOT render the event table when isLoading is true', async () => {
    const ctx = createRenderContext({
      isLoading: VueFull.ref(true),
      events: VueFull.ref([]),
      error: VueFull.ref(null),
    })

    const app = VueFull.createSSRApp({
      template: pageTemplate,
      setup: () => ctx,
      components: {
        PageHeader: stubDiv('PageHeader'),
        FilterBar: stubFilterBar(),
        LoadingState: {
          name: 'MockLoadingState',
          render(this: { title: string }) { return VueFull.h('div', { class: 'loading-indicator' }, this.title || 'Loading...') },
        },
        Input: stubDiv('Input'),
        Button: stubDiv('Button'),
      },
      directives: { model: {} },
    })

    const html = await renderToString(app)

    // Loading indicator must be present (rendered by LoadingState stub)
    expect(html).toContain('loading-indicator')
    // Table must NOT be rendered while loading
    expect(html).not.toContain('<table')
    expect(html).not.toContain('<tbody')
    expect(html).not.toContain('<tr')
  })

  test('AC4: shows empty-state message instead of the table when events array is empty (and not loading, no error)', async () => {
    const ctx = createRenderContext({
      isLoading: VueFull.ref(false),
      events: VueFull.ref([]),
      error: VueFull.ref(null),
    })

    const app = VueFull.createSSRApp({
      template: pageTemplate,
      setup: () => ctx,
      components: {
        PageHeader: stubDiv('PageHeader'),
        FilterBar: stubFilterBar(),
        LoadingState: stubDiv('LoadingState'),
        Input: stubDiv('Input'),
        Button: stubDiv('Button'),
      },
      directives: { model: {} },
    })

    const html = await renderToString(app)

    // Empty-state i18n key must appear
    expect(html).toContain('timeline.empty')
    // Table must NOT be rendered
    expect(html).not.toContain('<table')
    expect(html).not.toContain('<tbody')
    expect(html).not.toContain('<tr')
  })

  test('AC5: when error is set (non-null), the page renders no rows and no table', async () => {
    const ctx = createRenderContext({
      isLoading: VueFull.ref(false),
      events: VueFull.ref([]),
      error: VueFull.ref(new Error('Timeline service unavailable')),
    })

    const app = VueFull.createSSRApp({
      template: pageTemplate,
      setup: () => ctx,
      components: {
        PageHeader: stubDiv('PageHeader'),
        FilterBar: stubFilterBar(),
        LoadingState: {
          name: 'MockLoadingState',
          render(this: { title: string }) { return VueFull.h('div', { class: 'loading-indicator' }, this.title || 'Loading...') },
        },
        Input: stubDiv('Input'),
        Button: stubDiv('Button'),
      },
      directives: { model: {} },
    })

    const html = await renderToString(app)

    // Table rows and table must NOT be present regardless of whether error
    // is checked before or after the empty-state branch — the page must not
    // render any event rows when an error has occurred.
    expect(html).not.toContain('<table')
    expect(html).not.toContain('<tbody')
    expect(html).not.toContain('<tr')
    // Loading state should not show (isLoading is false)
    expect(html).not.toContain('loading-indicator')
    // The error branch must render (not the empty-state copy) — proves the
    // template checks `error` before `events.length === 0`.
    expect(html).toContain('timeline.error')
  })
})

describe('Timeline AC3/AC5 composable contract (SSR-verified reactive transitions)', () => {
  let pageTemplate: string

  beforeAll(() => {
    pageTemplate = extractTemplateSfc(readFileSync(pagePath, 'utf-8'))
  })

  test('isLoading transitions from true to false: SSR shows table after load completes', async () => {
    // Simulate the page after loadEvents resolves: isLoading=false, events populated, error=null
    const ctx = createRenderContext({
      isLoading: VueFull.ref(false),
      events: VueFull.ref([
        { id: 'e1', eventType: 't', actorId: 'a', action: 'x', createdAt: 'now', actorName: null, ticketRef: null, ticketTitle: null, statusChange: null },
      ]),
      error: VueFull.ref(null),
    })

    const app = VueFull.createSSRApp({
      template: pageTemplate,
      setup: () => ctx,
      components: {
        PageHeader: stubDiv('PageHeader'),
        FilterBar: stubFilterBar(),
        LoadingState: {
          name: 'MockLoadingState',
          render(this: { title: string }) { return VueFull.h('div', { class: 'loading-indicator' }, this.title || 'Loading...') },
        },
        Input: stubDiv('Input'),
        Button: stubDiv('Button'),
      },
      directives: { model: {} },
    })

    const html = await renderToString(app)
    expect(html).toContain('<table')
    expect(html).not.toContain('loading-indicator')
    expect(html).not.toContain('timeline.empty')
  })
})

describe('Timeline AC6/AC7 (Behavioral SSR): filter UI renders with correct bindings', () => {
  let pageTemplate: string

  beforeAll(() => {
    pageTemplate = extractTemplateSfc(readFileSync(pagePath, 'utf-8'))
  })

  function makeFilterApp(eventType: string, from: string, to: string) {
    const ctx = createRenderContext({
      eventTypeFilter: VueFull.ref(eventType),
      fromFilter: VueFull.ref(from),
      toFilter: VueFull.ref(to),
      isLoading: VueFull.ref(false),
      events: VueFull.ref([
        { id: 'e1', eventType: 'x', actorId: 'a', action: 'y', createdAt: 'now', actorName: null, ticketRef: null, ticketTitle: null, statusChange: null },
      ]),
      error: VueFull.ref(null),
    })

    return VueFull.createSSRApp({
      template: pageTemplate,
      setup: () => ctx,
      components: {
        PageHeader: stubDiv('PageHeader'),
        FilterBar: stubFilterBar(),
        LoadingState: stubDiv('LoadingState'),
        Input: {
          name: 'MockInput',
          props: { type: String, modelValue: String },
          render(this: { $props: { type: string; modelValue: string } }) {
            return VueFull.h('input', {
              type: this.$props.type,
              value: this.$props.modelValue,
              class: 'mock-input',
            })
          },
        },
        Button: stubDiv('Button'),
      },
      directives: { model: {} },
    })
  }

  test('AC6: event-type select renders with options from EVENT_TYPES and selected value bound to eventTypeFilter', async () => {
    const app = makeFilterApp('ticket_event', '', '')
    const html = await renderToString(app)

    // The <select> must contain all EVENT_TYPES options
    const optionMatches = html.match(/<option[^>]*value="([^"]*)"[^>]*>/g)
    expect(optionMatches).not.toBeNull()
    const values = (optionMatches ?? []).map((o: string) => {
      const m = o.match(/value="([^"]*)"/)
      return m ? m[1] : ''
    })
    expect(values).toEqual(expect.arrayContaining(['', 'ticket_event', 'agent_event', 'decision_event']))

    // The selected option should reflect the eventTypeFilter ref value ('ticket_event')
    expect(html).toContain('<option value="ticket_event" selected>')
  })

  test('AC6: re-rendering with a different eventTypeFilter shows the new value as selected', async () => {
    const app = makeFilterApp('agent_event', '', '')
    const html = await renderToString(app)

    // Now agent_event should be selected instead
    expect(html).toContain('<option value="agent_event" selected>')
    expect(html).not.toContain('<option value="ticket_event" selected>')
  })

  test('AC7: date inputs render with type="date" and values bound to fromFilter/toFilter', async () => {
    const app = makeFilterApp('', '2026-01-01', '2026-01-31')
    const html = await renderToString(app)

    // Both date inputs must be type="date"
    const dateInputs = html.match(/<input[^>]*type="date"[^>]*>/g)
    expect(dateInputs).not.toBeNull()
    expect(dateInputs?.length).toBe(2)

    // One must carry the from filter value
    expect(html).toContain('value="2026-01-01"')
    // One must carry the to filter value
    expect(html).toContain('value="2026-01-31"')
  })

  test('AC7: re-rendering with empty date filters shows empty values', async () => {
    const app = makeFilterApp('', '', '')
    const html = await renderToString(app)

    const dateInputs = html.match(/<input[^>]*type="date"[^>]*>/g)
    expect(dateInputs).not.toBeNull()
    expect(dateInputs?.length).toBe(2)

    // With empty filters, no value attributes should reference specific dates
    expect(html).not.toContain('value="2026-01-01"')
    // The inputs should still exist (they render even with empty values)
    expect(html).toContain('type="date"')
  })
})
