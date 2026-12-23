import { readFileSync } from 'fs'
import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockList, mockListItem } from '../helpers/mock-fixtures'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { ApiError } from '~/composables/useApi'

const cardFile = webFile('components', 'TicketMocks.vue')

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}

let mounted: Mounted | null = null
afterEach(() => {
  mounted?.unmount()
  mounted = null
})

async function mountCard(get: (path: string, options?: unknown) => Promise<unknown>) {
  const spy = jest.fn(get)
  const app = mountSfc(cardFile, {
    props: { slug: 'web', ticketId: 't1' },
    components: uiStubs,
    globals: { useI18n: enI18n, useApi: () => ({ $api: { get: spy } }) },
  })
  mounted = app
  await flush()
  return { app, get: spy }
}

const card = (app: Mounted) => app.one('[data-testid="ticket-mocks"]')

describe('TicketMocks', () => {
  test('lists the ticket\'s active mocks with versions and open comments', async () => {
    const { app, get } = await mountCard(async () => mockList([
      mockListItem('a', { title: 'Inbox row', approvedVersion: 2, openComments: 1 }),
      mockListItem('b', { title: 'Empty state', latestVersion: 1 }),
    ]))

    expect(get).toHaveBeenCalledWith('/projects/web/mocks', { query: { status: 'active', ticketId: 't1', page: 1, limit: 50 } })
    const rows = app.find('[data-testid="ticket-mock-row"]')
    expect(rows.map(row => row.props.to)).toEqual(['/web/mocks/a?v=3', '/web/mocks/b?v=1'])
    expect(rows.map(row => app.textOf(row))).toEqual(['Inbox rowv3Approved v21 open comment', 'Empty statev1'])
  })

  test.each([
    ['the ticket has no mocks', async () => mockList([])],
    ['the read is refused', async () => { throw new ApiError(403, 'no', undefined, 403) }],
    ['the read fails', async () => { throw new ApiError(500, 'boom', undefined, 500) }],
  ] as [string, () => Promise<unknown>][])('renders nothing when %s', async (_name, get) => {
    const { app } = await mountCard(get)
    expect(card(app)).toBeUndefined()
    expect(app.textOf(app.root)).toBe('')
  })

  test('takes a title as text', async () => {
    const title = '<img src=x>'
    const { app } = await mountCard(async () => mockList([mockListItem('a', { title })]))
    const [row] = app.find('[data-testid="ticket-mock-row"]')
    expect(row && app.textOf(row)).toContain(title)
    expect(readFileSync(cardFile, 'utf8')).not.toMatch(/v-html|innerHTML/)
  })

  test('the ticket page places the card in the ticket column, after its linked work', () => {
    const marker = (name: string) => ({ __esModule: true, default: { template: `<div data-testid="${name}" />` } })
    const ticket = { id: 't1', ref: 'WEB-1', title: 'Ticket', type: 'BUG', priority: 'HIGH', status: 'CREATED', createdAt: '2026-01-01T00:00:00Z', labels: [], links: [] }
    const previousWindow = globalThis.window
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: () => undefined, removeEventListener: () => undefined } })
    try {
      mounted = mountSfc(webFile('pages', '[project]', 'tickets', '[ref].vue'), {
        components: { ...uiStubs, NotFoundState: { render: () => null } },
        globals: {
          useRoute: () => ({ params: { project: 'web', ref: 'WEB-1' } }),
          useI18n: () => ({ t: (key: string) => key }),
          useApi: () => ({ $api: { get: async () => [] } }),
          useAppToast: () => ({ success: () => undefined, error: () => undefined }),
          useAsyncData: (key: string) => ({ data: ref(key.startsWith('ticket-web-') ? ticket : []), pending: ref(false), error: ref(null), refresh: async () => undefined }),
          useNuxtData: () => ({ data: ref(null) }),
          useProjectEvents: () => undefined,
          useProjectPermissions: () => projectPermissionsStub([]),
        },
        alias: {
          '~/components/TicketHeader.vue': marker('header'),
          '~/components/TicketFleetRuns.vue': marker('fleet-runs'),
          '~/components/TicketMocks.vue': marker('mocks'),
          '~/components/TicketActivity.vue': marker('activity'),
          '~/components/TicketProperties.vue': marker('properties'),
          '~/components/TicketWatchButton.vue': marker('watch'),
        },
      })
      const column = mounted.one('[data-testid="mocks"]')?.parent
      const order = (column?.children ?? []).map((child) => child.props['data-testid']).filter(Boolean)
      expect(order).toEqual(['header', 'fleet-runs', 'mocks'])
    } finally {
      mounted?.unmount()
      mounted = null
      if (previousWindow === undefined) delete (globalThis as { window?: Window }).window
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
    }
  })
})
