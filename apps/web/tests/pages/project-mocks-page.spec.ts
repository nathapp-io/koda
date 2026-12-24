import { readFileSync } from 'fs'
import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick, reactive } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockList, mockListItem } from '../helpers/mock-fixtures'
import { ApiError } from '~/composables/useApi'
import type { MockListDto } from '~/lib/mock-types'

const pageFile = webFile('pages', '[project]', 'mocks', 'index.vue')
const tableFile = webFile('components', 'fleet', 'mocks', 'MockListTable.vue')
const PATH = '/projects/web/mocks'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}

let mounted: Mounted | null = null
afterEach(() => {
  mounted?.unmount()
  mounted = null
})

// The real select is registered instead of its stub.
const { FleetNativeSelect: _select, ...stubs } = uiStubs

type Get = (path: string, options: { query: Record<string, unknown> }) => Promise<MockListDto>

async function mountPage(setup: { query?: Record<string, string>; get?: Get } = {}) {
  const get = jest.fn<Get>(setup.get ?? (async () => mockList([mockListItem('a')])))
  const route = reactive({ params: { project: 'web' }, query: { ...(setup.query ?? {}) } as Record<string, string> })
  const replace = jest.fn(async (to: { query: Record<string, string> }) => { route.query = to.query })
  const app = mountSfc(pageFile, {
    globals: {
      useI18n: enI18n,
      useApi: () => ({ $api: { get } }),
      useRoute: () => route,
      useRouter: () => ({ replace }),
    },
    components: stubs,
    fleetComponents: ['FleetNativeSelect'],
  })
  mounted = app
  await flush()
  return { app, get, replace, route }
}

const maybe = (app: Mounted, id: string): FakeNode | undefined => app.one(`[data-testid="${id}"]`)
const byTestId = (app: Mounted, id: string): FakeNode => {
  const found = maybe(app, id)
  if (!found) throw new Error(`not rendered: ${id}`)
  return found
}
const click = async (node: FakeNode): Promise<void> => {
  (node.props.onClick as () => void)()
  await flush()
}
const choose = async (app: Mounted, id: string, value: string): Promise<void> => {
  (byTestId(app, id).props.onChange as (event: unknown) => void)({ target: { value } })
  await flush()
}
const lastQuery = (get: jest.Mock<Get>) => get.mock.calls.at(-1)?.[1].query
const links = (app: Mounted, scope: FakeNode): [unknown, string][] =>
  app.find('[data-stub="nuxt-link"]', scope).map(link => [link.props.to, app.textOf(link)])

describe('project mocks page', () => {
  test('opens with the shared page header, which also names the browser tab', async () => {
    const { app } = await mountPage()
    expect(app.one('[data-stub="page-header"]')?.props.title).toBe('Mocks')
  })

  test('lists the active mocks with their links, versions and open comments', async () => {
    const item = mockListItem('a b', {
      title: 'Inbox row', approvedVersion: 2, openComments: 4, ticketId: 't1', ticketRef: 'WEB-7',
    })
    const { app, get } = await mountPage({ get: async () => mockList([item, mockListItem('c')]) })

    expect(get).toHaveBeenCalledWith(PATH, { query: { status: 'active', page: 1, limit: 50 } })
    const rows = app.find('[data-testid="mock-list-row"]')
    expect(rows).toHaveLength(2)
    const [first, second] = rows as [FakeNode, FakeNode]
    expect(links(app, first)).toEqual([
      ['/web/mocks/a%20b?v=3', 'Inbox row'],
      ['/web/threads/th1', 'Inbox redesign'],
      ['/web/tickets/WEB-7', 'WEB-7'],
    ])
    const cells = (row: FakeNode) => app.find('[data-stub="td"]', row).map(cell => app.textOf(cell))
    expect(cells(first).slice(3, 6)).toEqual(['v3', 'v2', '4'])
    expect(cells(second).slice(2, 6)).toEqual(['-', 'v3', '-', '0'])
    expect(app.find('[data-testid="mock-list-card"]')).toHaveLength(2)
  })

  test('takes the filters and the page from the URL, so they survive a reload', async () => {
    const { app, get } = await mountPage({ query: { status: 'all', approved: 'no', openComments: 'true', page: '2' } })
    expect(get.mock.calls).toEqual([[PATH, { query: { status: 'all', approved: 'false', openComments: 'true', page: 2, limit: 50 } }]])
    expect(byTestId(app, 'mock-list-status').props.value).toBe('all')
    expect(byTestId(app, 'mock-list-approved').props.value).toBe('no')
    expect(byTestId(app, 'mock-list-open').props['aria-pressed']).toBe(true)
  })

  test('a filter writes the URL, returns to page 1 and reads again', async () => {
    const { app, get, route } = await mountPage({ query: { page: '2' } })

    await choose(app, 'mock-list-status', 'archived')
    expect(route.query).toEqual({ status: 'archived' })
    expect(lastQuery(get)).toEqual({ status: 'archived', page: 1, limit: 50 })

    await choose(app, 'mock-list-approved', 'yes')
    expect(lastQuery(get)).toEqual({ status: 'archived', approved: 'true', page: 1, limit: 50 })

    await click(byTestId(app, 'mock-list-open'))
    expect(route.query).toEqual({ status: 'archived', approved: 'yes', openComments: 'true' })

    await click(byTestId(app, 'mock-list-open'))
    expect(lastQuery(get)).toEqual({ status: 'archived', approved: 'true', page: 1, limit: 50 })
  })

  test('pages through the list, keeping the filters', async () => {
    const { app, get, route } = await mountPage({
      query: { status: 'all' },
      get: async (_path, { query }) => mockList([mockListItem('a')], { total: 51, page: Number(query.page) }),
    })
    expect(app.textOf(byTestId(app, 'mock-list-page'))).toBe('Page 1 of 2')
    expect(byTestId(app, 'mock-list-prev').props.disabled).toBe(true)

    await click(byTestId(app, 'mock-list-next'))

    expect(route.query).toEqual({ status: 'all', page: '2' })
    expect(lastQuery(get)).toEqual({ status: 'all', page: 2, limit: 50 })
    expect(byTestId(app, 'mock-list-next').props.disabled).toBe(true)

    await click(byTestId(app, 'mock-list-prev'))
    expect(route.query).toEqual({ status: 'all' })
  })

  test('has no paging controls for one page of mocks', async () => {
    const { app } = await mountPage()
    expect(maybe(app, 'mock-list-page')).toBeUndefined()
  })

  test('a page past the end goes back to page 1', async () => {
    const { get, route } = await mountPage({
      query: { page: '9' },
      get: async (_path, { query }) => mockList(query.page === 1 ? [mockListItem('a')] : [], { total: 1 }),
    })
    expect(route.query).toEqual({})
    expect(lastQuery(get)).toEqual({ status: 'active', page: 1, limit: 50 })
  })

  test.each([
    [{}, 'No mocks yet. Ask the agent to show you.'],
    [{ status: 'archived' }, 'No mocks match these filters.'],
  ] as [Record<string, string>, string][])('words the empty list for %j', async (query, message) => {
    const { app } = await mountPage({ query, get: async () => mockList([]) })
    expect(app.one('[data-stub="empty-state"]')?.props.message).toBe(message)
    expect(app.find('[data-testid="mock-list-row"]')).toHaveLength(0)
  })

  test('shows no access on a 403, with no filters, and reads nothing again', async () => {
    const { app, get, route } = await mountPage({ get: async () => { throw new ApiError(403, 'no', undefined, 403) } })
    expect(app.textOf(byTestId(app, 'mock-list-refused'))).toBe('You cannot see the mocks of this project.')
    expect(maybe(app, 'mock-list-status')).toBeUndefined()

    route.query = { status: 'all' }
    await flush()

    expect(get).toHaveBeenCalledTimes(1)
  })

  test('shows an error with a retry', async () => {
    let fail = true
    const { app } = await mountPage({
      get: async () => {
        if (fail) throw new ApiError(500, 'boom', undefined, 500)
        return mockList([mockListItem('a')])
      },
    })
    const error = app.one('[data-stub="error-state"]')
    expect(error).toBeDefined()

    fail = false
    ;(error?.props.onRetry as () => void)()
    await flush()

    expect(app.find('[data-testid="mock-list-row"]')).toHaveLength(1)
  })

  test('offers no action on a mock and takes its names as text', async () => {
    const title = '<img src=x>'
    const { app } = await mountPage({ get: async () => mockList([mockListItem('a', { title, threadTitle: title })]) })
    const row = byTestId(app, 'mock-list-row')
    expect(app.find('[data-stub="button"]', row)).toHaveLength(0)
    expect(links(app, row).map(([, text]) => text)).toEqual([title, title])
    for (const file of [pageFile, tableFile]) expect(readFileSync(file, 'utf8')).not.toMatch(/v-html|innerHTML/)
  })
})
