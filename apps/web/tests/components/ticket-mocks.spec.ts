import { readFileSync } from 'fs'
import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockList, mockListItem } from '../helpers/mock-fixtures'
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

  test('the ticket page places the card after its linked work', () => {
    const page = readFileSync(webFile('pages', '[project]', 'tickets', '[ref].vue'), 'utf8')
    expect(page).toContain('<TicketMocks :slug="slug" :ticket-id="ticket.id" />')
    expect(page.indexOf('<TicketMocks ')).toBeGreaterThan(page.indexOf('/threads/${thread.id}'))
  })
})
