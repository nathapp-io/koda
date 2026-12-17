import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, ref, reactive, watch } from 'vue'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { permissionSet } from '~/lib/permissions'

const timelinePage = webFile('pages', '[project]', 'timeline.vue')
const auditPage = webFile('pages', 'admin', 'audit.vue')

type EventRow = { id: string; eventType: string; actorId: string; actorName: string | null; action: string; statusChange: null; ticketRef: null; ticketTitle: null; createdAt: string }
const event = (id: string): EventRow => ({ id, eventType: 'ticket_event', actorId: 'u1', actorName: null, action: id, statusChange: null, ticketRef: null, ticketTitle: null, createdAt: '2026-12-10T00:00:00Z' })

function mountTimeline() {
  const events = ref<EventRow[]>([event('previous')])
  const fromFilter = ref('')
  const toFilter = ref('')
  const eventTypeFilter = ref('')
  const loadEvents = jest.fn(async () => undefined)
  const applyFilters = jest.fn(async () => undefined)
  const loadMore = jest.fn(async () => undefined)
  const api = { events, fromFilter, toFilter, eventTypeFilter, loadEvents, applyFilters, loadMore, isLoading: ref(false), error: ref(null), hasMore: ref(true) }
  const app = mountSfc(timelinePage, {
    components: uiStubs,
    globals: {
      useRoute: () => ({ params: { project: 'demo' } }), useI18n: () => enI18n(),
      useAppToast: () => ({ error: jest.fn() }), useProjectMemberNames: () => ({ nameOf: () => null, load: async () => undefined }),
      useProjectAgentNames: () => ({ nameOf: () => null, load: async () => undefined }),
      useTimelineEvents: () => api,
      onMounted: (fn: () => unknown) => { /* exercised separately after test state setup */ void fn },
    },
  })
  return { app, api, events }
}

async function changeTimeline(app: Mounted, id: string): Promise<void> {
  const handler = app.one(`[id="${id}"]`)?.props.onChange
  if (typeof handler !== 'function') throw new Error(`Missing change handler: ${id}`)
  await handler()
  await Vue.nextTick()
}

describe('reversed date range page behavior', () => {
  test('AC-4/5: Timeline refuses a reversed window, retains rows and connects validation to both dates', async () => {
    const p = mountTimeline()
    p.api.fromFilter.value = '2026-12-15'
    p.api.toFilter.value = '2026-12-10'
    await Vue.nextTick()
    await changeTimeline(p.app, 'timeline-from')
    expect(p.api.applyFilters).not.toHaveBeenCalled()
    expect(p.events.value.map(row => row.id)).toEqual(['previous'])
    expect(p.app.text()).toContain('The start date must be on or before the end date')
    for (const id of ['timeline-from', 'timeline-to']) {
      const input = p.app.one(`[id="${id}"]`)
      expect(input?.props['aria-invalid']).toBe('true')
      expect(input?.props['aria-describedby']).toBe('timeline-date-error')
    }
    p.app.unmount()
  })

  test('AC-9: correcting the Timeline range clears validation and performs one fetch', async () => {
    const p = mountTimeline()
    p.api.fromFilter.value = '2026-12-15'
    p.api.toFilter.value = '2026-12-10'
    await Vue.nextTick()
    await changeTimeline(p.app, 'timeline-from')
    const errorText = enI18n().t('common.dateRange.reversed')
    expect(p.app.text()).toContain(errorText)
    expect(p.api.applyFilters).not.toHaveBeenCalled()
    p.api.toFilter.value = '2026-12-20'
    await Vue.nextTick()
    await changeTimeline(p.app, 'timeline-to')
    expect(p.app.text()).not.toContain(errorText)
    expect(p.app.one('[id="timeline-date-error"]')).toBeUndefined()
    for (const id of ['timeline-from', 'timeline-to']) {
      expect(p.app.one(`[id="${id}"]`)?.props['aria-invalid']).toBeUndefined()
    }
    expect(p.api.applyFilters).toHaveBeenCalledTimes(1)
    p.app.unmount()
  })

  test('Timeline event-type changes are blocked while the date range is reversed', async () => {
    const p = mountTimeline()
    p.api.fromFilter.value = '2026-12-15'
    p.api.toFilter.value = '2026-12-10'
    p.api.eventTypeFilter.value = 'agent_event'
    await Vue.nextTick()
    await p.app.one('[id="timeline-event-type"]')?.props.onChange?.()
    expect(p.api.applyFilters).not.toHaveBeenCalled()
    expect(p.events.value.map(row => row.id)).toEqual(['previous'])
    p.app.unmount()
  })

  test('AC-10: Timeline Load more is blocked while the range is reversed', async () => {
    const p = mountTimeline()
    p.api.fromFilter.value = '2026-12-15'
    p.api.toFilter.value = '2026-12-10'
    await Vue.nextTick()
    const loadMore = p.app.find('[data-stub="button"]').find(button => p.app.textOf(button) === enI18n().t('timeline.loadMore'))
    if (!loadMore || typeof loadMore.props.onClick !== 'function') throw new Error('Missing Load more action')
    await loadMore.props.onClick()
    expect(p.api.loadMore).not.toHaveBeenCalled()
    expect(p.events.value.map(row => row.id)).toEqual(['previous'])
    p.app.unmount()
  })

  test('AC-6: reversed Audit URL on mount suppresses the entries request', async () => {
    const get = jest.fn(async () => ({ keys: [] }))
    const page = mountSfc(auditPage, {
      components: uiStubs,
      globals: {
        ref, computed, watch, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
        useI18n: () => enI18n(), useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
        useApi: () => ({ $api: { get } }),
        useRoute: () => reactive({ params: {}, query: { from: '2026-12-15', to: '2026-12-10' } }),
        useRouter: () => ({ replace: jest.fn() }),
        useGlobalPermissions: () => ({ permissions: computed(() => permissionSet(['audit.read'])), pending: ref(false), error: ref(null), refresh: async () => undefined }),
        definePageMeta: () => undefined,
      },
    })
    await Vue.nextTick()
    expect(get.mock.calls.filter(([path]) => path === '/audit')).toHaveLength(0)
    expect(page.text()).toContain('The start date must be on or before the end date')
    page.unmount()
  })

  test('AC-7: Audit keeps seeded table rows after a reversed query change', async () => {
    const route = reactive({ params: {}, query: { from: '2026-12-10', to: '2026-12-15' } })
    const record = { id: 'saved', key: 'ticket.create', resourceType: 'ticket', resourceId: 't1', projectId: 'p1', actor: { type: 'USER', id: 'u1' }, onBehalfOf: null, origin: 'rest', approval: { requiredMode: 'none', satisfiedBy: 'none', approverType: null, approverId: null, requestId: null }, correlationId: 'c', summary: 'saved row', display: { actor: 'Ada', onBehalfOf: null, approver: null, project: { slug: 'demo', name: 'Demo' } }, createdAt: '2026-12-10T00:00:00.000Z' }
    const get = jest.fn(async (path: string) => path === '/audit/keys' ? { keys: [] } : { records: [record], total: 1, current: 1, size: 50, hasNext: false, hasPrev: false })
    const page = mountSfc(auditPage, {
      components: uiStubs,
      globals: {
        ref, computed, watch, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
        useI18n: () => enI18n(), useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
        useApi: () => ({ $api: { get } }), useRoute: () => route,
        useRouter: () => ({ replace: jest.fn() }),
        useGlobalPermissions: () => ({ permissions: computed(() => permissionSet(['audit.read'])), pending: ref(false), error: ref(null), refresh: async () => undefined }),
        definePageMeta: () => undefined,
      },
    })
    await Vue.nextTick()
    expect(get.mock.calls.filter(([path]) => path === '/audit')).toHaveLength(1)
    route.query = { from: '2026-12-15', to: '2026-12-10' }
    await Vue.nextTick()
    await Vue.nextTick()
    expect(get.mock.calls.filter(([path]) => path === '/audit')).toHaveLength(1)
    expect(page.text()).toContain('The start date must be on or before the end date')
    expect(page.text()).toContain('saved row')
    expect(page.one('[id="audit-from"]')?.props['aria-invalid']).toBe('true')
    page.unmount()
  })


})
