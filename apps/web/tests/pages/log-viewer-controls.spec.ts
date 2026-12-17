import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { mountSfc, webFile, type FakeNode } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { FleetJobLogEntriesDto, FleetJobLogListDto, FleetJobLogStreamDto } from '../../lib/fleet-log-types'

/**
 * US-009 (findings 08-02, 08-04, 08-05, 08-06, 08-07): the logs page's controls — a deliberate pause surviving a
 * filter change, an honest Download scope and expiry, the 256-character search cap, and arrow-key stream tabs.
 * Every assertion drives the page's real handlers; the shared focus helper (authored by US-001) is aliased so the
 * tab successor's focus call is observable without a DOM.
 */
const pageFile = webFile('pages', '[project]', 'fleet', 'jobs', '[id]', 'logs.vue')

const page = (over: Partial<FleetJobLogEntriesDto> = {}): FleetJobLogEntriesDto => ({
  entries: [{ offset: 0, length: 40, level: 'info', message: 'started', storyId: 'US-001', stage: 'run' }],
  nextCursor: 0, scannedFrom: 0, scannedTo: 40, atEnd: true, size: 40, complete: false, truncated: false, ...over,
})
const stream = (name: 'run' | 'stdout' | 'stderr', over: Partial<FleetJobLogStreamDto> = {}): FleetJobLogStreamDto => ({
  stream: name, sizeBytes: 40, complete: false, truncated: false, source: 'stream', expired: false, updatedAt: 'x', ...over,
})
const attempt = (leaseEpoch: number) => ({
  leaseEpoch, legacySampled: false, streams: [stream('run'), stream('stdout', { sizeBytes: 20 }), stream('stderr', { sizeBytes: 0, complete: true })],
})
const list = (over: Partial<FleetJobLogListDto> = {}): FleetJobLogListDto => ({ attempts: [attempt(1)], ...over })

/** Every node under the mount, so a test can prove a tab stop is unique across the whole page. */
function allNodes(n: FakeNode, into: FakeNode[] = []): FakeNode[] {
  into.push(n)
  n.children.forEach((child) => { allNodes(child, into) })
  return into
}

interface MountPageOptions {
  state?: string
  list?: FleetJobLogListDto
  entries?: Array<FleetJobLogEntriesDto | Error>
  query?: Record<string, string>
}

function mountPage(opts: MountPageOptions = {}) {
  const route = reactive({
    params: { project: 'koda', id: 'j1' },
    query: { ...(opts.query ?? {}) } as Record<string, string>,
    fullPath: '/koda/fleet/jobs/j1/logs',
  })
  const replace = jest.fn(async ({ query }: { query: Record<string, string> }) => {
    route.query = query
    route.fullPath = `/koda/fleet/jobs/j1/logs?${new URLSearchParams(query).toString()}`
  })
  const answers = [...(opts.entries ?? [page()])]
  const entries = jest.fn(async (_stream: string, _query: Record<string, string>) => {
    const next = answers.shift() ?? page({ entries: [], nextCursor: 40, scannedFrom: 40, scannedTo: 40 })
    if (next instanceof Error) throw next
    return next
  })
  // US-001's shared helper: aliased so the stream tabs' focus call is observable in this DOM-less harness.
  const focusById = jest.fn((_id: string, _doc?: unknown): boolean => true)
  const job = { id: 'j1', feature: 'login', threadTitle: null, command: 'RUN', state: opts.state ?? 'RUNNING', leaseEpoch: 1, stories: [{ id: 'US-001' }] }
  const app = mountSfc(pageFile, {
    components: uiStubs,
    alias: { '~/composables/useApi': apiModule, '~/lib/focus-target': { __esModule: true, focusById } },
    globals: {
      ref, computed, watch, nextTick, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
      definePageMeta: () => undefined,
      useRoute: () => route,
      useRouter: () => ({ replace }),
      useI18n: () => enI18n(),
      useFleetJobs: () => ({ get: jest.fn(async () => job) }),
      useFleetJobLogs: () => ({
        list: jest.fn(async () => opts.list ?? list()),
        entries,
        downloadHref: (name: string, epoch: number) => `/api/dl/${name}/${epoch}`,
      }),
      useProjectEvents: () => undefined,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await nextTick()
    }
  }
  const byId = (id: string): FakeNode[] => app.find(`[data-testid="${id}"]`)
  const text = (id: string): string => app.textOf(byId(id)[0])
  const click = (id: string): void => (byId(id)[0].props.onClick as () => void)()
  /** Scrolls the pane away from the bottom, which is how an operator pauses a followed stream. */
  const pause = (): void => {
    const scroller = byId('fleet-log-scroller')[0] as FakeNode & Record<string, number>
    Object.assign(scroller, { scrollTop: 0, clientHeight: 100, scrollHeight: 1000 })
    const onScroll = scroller.props.onScroll as () => void
    onScroll()
  }
  const typeText = (value: string): void => {
    const onChange = byId('fleet-log-filter-text')[0].props.onChange as (e: unknown) => void
    onChange({ target: { value } })
  }
  const pickLevel = (value: string): void => {
    const select = app.find('[data-stub="fleet-select"]').find((n) => n.props.testid === 'fleet-log-filter-level') as FakeNode
    const onUpdate = select.props['onUpdate:modelValue'] as (v: string) => void
    onUpdate(value)
  }
  /** The stream tab node, found by the id the tablist gives it. */
  const tab = (name: string): FakeNode => app.find(`[id="fleet-log-tab-${name}"]`)[0]
  const press = (name: string, key: string): { preventDefault: jest.Mock } => {
    const event = { key, preventDefault: jest.fn() }
    const onKeydown = tab(name).props.onKeydown as (e: unknown) => void
    onKeydown(event)
    return event
  }
  const tabStops = (): FakeNode[] => allNodes(app.root).filter((n) => n.props.tabindex === 0)
  return { app, route, replace, entries, focusById, settle, byId, text, click, pause, typeText, pickLevel, tab, press, tabStops }
}

describe('Log viewer pause across filter changes (08-02)', () => {
  test('AC-1: a level or text filter applied while paused keeps the viewer paused', async () => {
    const p = mountPage({ entries: [page(), page(), page(), page()] })
    await p.settle()
    expect(p.byId('fleet-log-following')).toHaveLength(1)
    p.pause()
    await p.settle()
    expect(p.byId('fleet-log-following')).toHaveLength(0)

    p.pickLevel('error')
    await p.settle()
    expect(p.replace).toHaveBeenLastCalledWith({ query: { epoch: '1', level: 'error' } })
    expect(p.byId('fleet-log-following')).toHaveLength(0)

    p.typeText('started')
    await p.settle()
    expect(p.replace).toHaveBeenLastCalledWith({ query: { epoch: '1', level: 'error', q: 'started' } })
    expect(p.byId('fleet-log-following')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-2: Jump to latest is still offered after the filter change and resumes following', async () => {
    const p = mountPage({ entries: [page(), page(), page(), page()] })
    await p.settle()
    p.pause()
    await p.settle()
    p.pickLevel('warn')
    await p.settle()
    expect(p.byId('fleet-log-following')).toHaveLength(0)
    expect(p.byId('fleet-log-jump')).toHaveLength(1)

    p.click('fleet-log-jump')
    await p.settle()
    expect(p.entries).toHaveBeenLastCalledWith('run', { direction: 'backward', limit: '200', leaseEpoch: '1', level: 'warn' })
    expect(p.byId('fleet-log-following')).toHaveLength(1)
    p.app.unmount()
  })
})

describe('Log viewer labels a finished log rather than a live stream (08-02)', () => {
  test('AC-3: an older attempt of a running job reports Completed, not Following', async () => {
    const p = mountPage({ list: list({ attempts: [attempt(2), attempt(1)] }), query: { epoch: '1' } })
    await p.settle()
    expect(p.text('fleet-log-completed')).toBe('Completed')
    expect(p.byId('fleet-log-following')).toHaveLength(0)
    expect(p.byId('fleet-log-jump')).toHaveLength(0)
    p.app.unmount()
  })

  test('a terminal job reports Completed after Jump to latest instead of a live Following', async () => {
    const p = mountPage({ state: 'COMPLETED', entries: [page({ complete: true }), page({ complete: true })] })
    await p.settle()
    expect(p.byId('fleet-log-following')).toHaveLength(0)
    p.click('fleet-log-jump')
    await p.settle()
    expect(p.text('fleet-log-completed')).toBe('Completed')
    expect(p.byId('fleet-log-following')).toHaveLength(0)
    p.app.unmount()
  })
})

describe('Log download scope and expiry (08-04, 08-05)', () => {
  test('AC-4: with an active filter the control reads the full log and says filters are not applied', async () => {
    const p = mountPage({ query: { level: 'error' } })
    await p.settle()
    expect(p.text('fleet-log-download')).toBe('Download full log')
    expect(p.text('fleet-log-download-scope')).toBe('Filters are not applied to the download')
    expect(p.byId('fleet-log-download')[0].props.href).toBe('/api/dl/run/1')
    p.app.unmount()
  })

  test('AC-5: with no active filter the control keeps its label and shows no scope note', async () => {
    const p = mountPage()
    await p.settle()
    expect(p.text('fleet-log-download')).toBe('Download')
    expect(p.byId('fleet-log-download-scope')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-6: a stream that answers 410 offers no Download, even while the list summary still looks valid', async () => {
    const p = mountPage({ entries: [new ApiError(410, 'This log was deleted after the retention window')] })
    await p.settle()
    expect(p.byId('fleet-log-notice-expired')).toHaveLength(1)
    expect(p.byId('fleet-log-download')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-7: selecting a valid stream after a 410 brings the Download control back', async () => {
    const p = mountPage({ entries: [new ApiError(410, 'This log was deleted after the retention window'), page()] })
    await p.settle()
    expect(p.byId('fleet-log-download')).toHaveLength(0)

    p.click('fleet-log-tab-stdout')
    await p.settle()
    expect(p.replace).toHaveBeenLastCalledWith({ query: { stream: 'stdout', epoch: '1' } })
    expect(p.byId('fleet-log-download')).toHaveLength(1)
    expect(p.byId('fleet-log-download')[0].props.href).toBe('/api/dl/stdout/1')
    p.app.unmount()
  })
})

describe('Log search cap (08-06)', () => {
  test('AC-9: a 257-character search explains the cap and the field, URL and request carry the same 256 characters', async () => {
    const capped = 'a'.repeat(256)
    const p = mountPage({ entries: [page(), page(), page()] })
    await p.settle()
    expect(p.byId('fleet-log-search-truncated')).toHaveLength(0)

    p.typeText('a'.repeat(257))
    await p.settle()
    expect(p.text('fleet-log-search-truncated')).toBe('Search is limited to 256 characters')
    expect(p.byId('fleet-log-filter-text')[0].props['model-value']).toBe(capped)
    expect(p.replace).toHaveBeenLastCalledWith({ query: { epoch: '1', q: capped } })
    expect(p.route.query.q).toHaveLength(256)
    expect(p.entries).toHaveBeenLastCalledWith('run', { direction: 'backward', limit: '200', leaseEpoch: '1', q: capped })

    p.typeText('started')
    await p.settle()
    expect(p.byId('fleet-log-search-truncated')).toHaveLength(0)
    expect(p.entries).toHaveBeenLastCalledWith('run', { direction: 'backward', limit: '200', leaseEpoch: '1', q: 'started' })
    p.app.unmount()
  })

  test('AC-9 (deep link): an over-cap q in the URL is cut on load so the address bar, the field and the request agree', async () => {
    const capped = 'a'.repeat(256)
    const p = mountPage({ query: { q: 'a'.repeat(257) }, entries: [page(), page()] })
    await p.settle()

    // The address bar is rewritten to what is actually in effect — one replace, with the cut search.
    expect(p.replace).toHaveBeenCalledTimes(1)
    expect(p.replace).toHaveBeenLastCalledWith({ query: { q: capped } })
    expect(p.route.query.q).toHaveLength(256)
    // The field shows the same value, the notice still explains the cut, and the request carries it once.
    expect(p.byId('fleet-log-filter-text')[0].props['model-value']).toBe(capped)
    expect(p.text('fleet-log-search-truncated')).toBe('Search is limited to 256 characters')
    expect(p.entries).toHaveBeenCalledTimes(1)
    expect(p.entries).toHaveBeenLastCalledWith('run', { direction: 'backward', limit: '200', leaseEpoch: '1', q: capped })
    p.app.unmount()
  })

  test('a deep link that is already canonical writes nothing back to the URL', async () => {
    const p = mountPage({ query: { level: 'error', q: 'started' }, entries: [page()] })
    await p.settle()
    expect(p.replace).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test('changing another filter after a truncated search keeps the cap notice: the search itself did not change', async () => {
    const capped = 'a'.repeat(256)
    const p = mountPage({ entries: [page(), page(), page(), page()] })
    await p.settle()
    p.typeText('a'.repeat(257))
    await p.settle()
    expect(p.text('fleet-log-search-truncated')).toBe('Search is limited to 256 characters')

    p.pickLevel('error')
    await p.settle()
    expect(p.replace).toHaveBeenLastCalledWith({ query: { epoch: '1', level: 'error', q: capped } })
    expect(p.byId('fleet-log-filter-text')[0].props['model-value']).toBe(capped)
    expect(p.text('fleet-log-search-truncated')).toBe('Search is limited to 256 characters')

    // Replacing the search itself is the thing that drops the notice.
    p.typeText('started')
    await p.settle()
    expect(p.replace).toHaveBeenLastCalledWith({ query: { epoch: '1', level: 'error', q: 'started' } })
    expect(p.byId('fleet-log-search-truncated')).toHaveLength(0)
    p.app.unmount()
  })
})

describe('Stream tab keyboard navigation (08-07)', () => {
  test('AC-10: ArrowRight selects the next stream, focuses its tab, and only the selected tab is a tab stop', async () => {
    const p = mountPage({ entries: [page(), page(), page()] })
    await p.settle()
    expect(p.tab('run').props.id).toBe('fleet-log-tab-run')
    expect(p.tab('stdout').props.id).toBe('fleet-log-tab-stdout')
    expect(p.tab('stderr').props.id).toBe('fleet-log-tab-stderr')
    expect(p.tab('run').props.tabindex).toBe(0)
    expect(p.tab('stdout').props.tabindex).toBe(-1)
    expect(p.tab('stderr').props.tabindex).toBe(-1)
    expect(p.tabStops()).toHaveLength(1)
    expect(p.focusById).not.toHaveBeenCalled()

    const event = p.press('run', 'ArrowRight')
    await p.settle()
    expect(event.preventDefault).toHaveBeenCalled()
    expect(p.replace).toHaveBeenLastCalledWith({ query: { stream: 'stdout', epoch: '1' } })
    expect(p.entries).toHaveBeenLastCalledWith('stdout', { direction: 'backward', limit: '200', leaseEpoch: '1' })
    expect(p.focusById).toHaveBeenCalledWith('fleet-log-tab-stdout')
    expect(p.tab('stdout').props.tabindex).toBe(0)
    expect(p.tab('run').props.tabindex).toBe(-1)
    expect(p.tabStops().map((n) => n.props.id)).toEqual(['fleet-log-tab-stdout'])
    p.app.unmount()
  })

  test('ArrowLeft wraps to the last stream and a non-arrow key leaves the selection alone', async () => {
    const p = mountPage({ entries: [page(), page()] })
    await p.settle()
    p.press('run', 'Enter')
    await p.settle()
    expect(p.replace).not.toHaveBeenCalled()
    expect(p.focusById).not.toHaveBeenCalled()

    p.press('run', 'ArrowLeft')
    await p.settle()
    expect(p.replace).toHaveBeenLastCalledWith({ query: { stream: 'stderr', epoch: '1' } })
    expect(p.focusById).toHaveBeenCalledWith('fleet-log-tab-stderr')
    expect(p.tabStops().map((n) => n.props.id)).toEqual(['fleet-log-tab-stderr'])
    p.app.unmount()
  })
})
