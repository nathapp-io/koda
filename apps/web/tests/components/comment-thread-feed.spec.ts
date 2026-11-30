import { expect, test } from '@jest/globals'
import { nextTick, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { FeedEvent } from '../../lib/ticket-feed'

/** R3-16: the Activity feed interleaves the ticket's events with its comments, by time. */
const comments = [
  { id: 'c1', body: 'first', type: 'GENERAL', createdAt: '2026-11-02T00:00:00.000Z' },
  { id: 'c2', body: 'second', type: 'GENERAL', createdAt: '2026-11-04T00:00:00.000Z' },
]
const events: FeedEvent[] = [
  { id: 'e1', at: '2026-11-01T00:00:00.000Z', type: 'created', actorName: 'Ann' },
  { id: 'e2', at: '2026-11-03T00:00:00.000Z', type: 'status', actorName: 'Ann', fromStatus: 'CREATED', toStatus: 'VERIFIED' },
  { id: 'e3', at: '2026-11-05T00:00:00.000Z', type: 'assigned', actorName: 'Ann', assigneeName: null, unassigned: true },
  { id: 'e3b', at: '2026-11-05T12:00:00.000Z', type: 'assigned', actorName: 'Ann', assigneeName: null, unassigned: false },
  { id: 'e4', at: '2026-11-06T00:00:00.000Z', type: 'prMerged', prNumber: 7 },
]

/** The feed's rows in render order (the helper's selectors match attribute values, not presence). */
const feedOrder = (app: ReturnType<typeof mountSfc>): unknown[] =>
  app.find('div').map((node) => node.props['data-feed-item']).filter((id) => id !== undefined)

function mount(withEvents: boolean) {
  return mountSfc(webFile('components', 'CommentThread.vue'), {
    props: { projectSlug: 'web', ticketRef: 'WEB-1', ...(withEvents ? { events } : {}) },
    components: uiStubs,
    alias: { '~/lib/markdown': { renderMarkdownWithoutImages: (markdown: string) => markdown } },
    globals: {
      useApi: () => ({ $api: { get: async () => comments } }),
      useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useAppToast: () => ({ success: () => undefined, error: () => undefined }),
      useProjectMemberNames: () => ({ load: async () => undefined, nameOf: () => null }),
      useAsyncData: (_key: string, loader: () => Promise<unknown>) => ({ data: ref(comments), pending: ref(false), error: ref(null), refresh: loader }),
    },
  })
}

test('R3-16: events sit between comments in time order and are worded', async () => {
  const app = mount(true)
  await nextTick()
  const order = feedOrder(app)
  expect(order).toEqual(['e1', 'c1', 'e2', 'c2', 'e3', 'e3b', 'e4'])
  const text = app.find('[data-testid="ticket-feed-event"]').map((node) => app.textOf(node)).join(' | ')
  expect(text).toContain('Ann')
  expect(text).toContain('Created')
  expect(text).toContain('Verified')
  expect(text).toContain('unassigned')
  // An assignee that no longer resolves is named as such, never reported as an unassignment.
  expect(text).toContain('a former member')
  expect(text).toContain('#7')
  app.unmount()
})

test('R3-16: without events the thread lists only its comments', async () => {
  const app = mount(false)
  await nextTick()
  expect(app.find('[data-testid="ticket-feed-event"]')).toHaveLength(0)
  expect(feedOrder(app)).toEqual(['c1', 'c2'])
  app.unmount()
})
