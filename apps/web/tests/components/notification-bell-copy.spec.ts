import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref } from 'vue'
import { mountSfc, webFile, type FakeNode } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { NotificationDto } from '~/lib/notification-types'

// R3-52: a notification title wraps instead of truncating, and each row carries its local time.
const bell = webFile('components', 'NotificationBell.vue')
const longTitle: NotificationDto = {
  id: 'n1', category: 'ASSIGNED', kind: 'ticket_assigned', title: 'fallback', body: null,
  link: '/koda/tickets/KODA-1', params: { ref: 'KODA-1', ticketTitle: 'A long ticket title that should wrap onto a second line', actorName: 'Ann' },
  projectId: 'p1', actorId: 'u2', readAt: null, resolvedAt: null, createdAt: '2026-10-08T09:30:00.000Z',
}

function mountOpen() {
  const app = mountSfc(bell, {
    components: uiStubs,
    alias: {
      '~/composables/useNotifications': { useNotifications: () => ({ unreadCount: ref(1), latest: ref([longTitle]), refresh: async () => undefined, markRead: async () => undefined, markAllRead: async () => undefined }) },
      '~/composables/useUserEvents': { useUserEvents: () => undefined },
    },
    globals: { useI18n: () => enI18n(), navigateTo: async () => undefined, useAppToast: () => toastRecorder() },
  })
  return app
}

describe('NotificationBell popover copy (R3-52)', () => {
  test('the title wraps (up to two lines) instead of truncating the useful part', async () => {
    const app = mountOpen()
    const bellButton = app.one('[data-testid="notification-bell"]') as FakeNode
    bellButton.props.onClick?.()
    await Vue.nextTick()
    await new Promise(resolve => setImmediate(resolve))
    const item = app.find('[data-testid="notification-item"]')[0]
    const title = app.find('span', item).find(span => app.textOf(span).includes('A long ticket title')) as FakeNode
    expect(String(title.props.class)).toContain('line-clamp-2')
    expect(String(title.props.class)).not.toContain('truncate')
    app.unmount()
  })

  test('each notification shows its local time', async () => {
    const app = mountOpen()
    const bellButton = app.one('[data-testid="notification-bell"]') as FakeNode
    bellButton.props.onClick?.()
    await Vue.nextTick()
    await new Promise(resolve => setImmediate(resolve))
    const time = app.find('[data-testid="notification-time"]')[0]
    expect(time).toBeDefined()
    expect(app.textOf(time as FakeNode).length).toBeGreaterThan(0)
    expect(app.textOf(time as FakeNode)).not.toBe('-')
    app.unmount()
  })
})
