import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { localeI18n, uiStubs } from '../helpers/fleet-harness'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'
import type { NotificationDto, NotificationPage } from '~/lib/notification-types'

/**
 * operator-heartbeats-reminders US-011 AC-12/AC-13 — the inbox words the two heartbeat notifications
 * with the name of the heartbeat, in both languages, and shows a `reminder_due` notification with the
 * title the API sent it with (that kind has no words of its own in the web).
 */
const en = localeI18n(enLocale as Record<string, unknown>)
const zh = localeI18n(zhLocale as Record<string, unknown>)

const row = (over: Partial<NotificationDto> = {}): NotificationDto => ({
  id: 'n1',
  category: 'FLEET_HEALTH',
  kind: 'heartbeat_late',
  title: 'Heartbeat Database backup is late',
  body: null,
  link: '/admin/operator',
  params: { name: 'Database backup' },
  projectId: null,
  actorId: null,
  readAt: null,
  resolvedAt: null,
  createdAt: '2026-10-08T00:00:00Z',
  ...over,
})

async function mountInbox(records: readonly NotificationDto[], locale: 'en' | 'zh') {
  const page: NotificationPage = { records: [...records], total: records.length, size: 20, current: 1, hasNext: false }
  const i18n = { ...(locale === 'zh' ? zh : en), locale: ref(locale) }
  const app = mountSfc(webFile('pages', 'notifications.vue'), {
    components: uiStubs,
    alias: {
      '~/composables/useNotifications': {
        useNotifications: () => ({
          list: jest.fn(async () => page), markRead: jest.fn(), markAllRead: jest.fn(),
          unreadCount: ref(0), refresh: jest.fn(async () => undefined),
        }),
      },
      '~/composables/useUserEvents': { useUserEvents: jest.fn() },
    },
    globals: {
      useI18n: () => i18n,
      useAppToast: () => ({ error: jest.fn() }),
      definePageMeta: jest.fn(),
      navigateTo: jest.fn(),
    },
  })
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
  return app
}

describe('the inbox — reminder_due and the heartbeat kinds (US-011)', () => {
  test('AC-12: a reminder_due notification shows the title the API sent, with the REMINDERS category label', async () => {
    const app = await mountInbox([row({
      id: 'n2', category: 'REMINDERS', kind: 'reminder_due',
      title: 'Refresh the runner snapshot', body: 'Refresh the runner snapshot',
      link: '/reminders', params: { reminderId: 'r1' },
    })], 'en')

    const line = app.one('[data-testid="notifications-row"]')
    if (!line) throw new Error(`no inbox row in: ${app.text()}`)
    // The words, never a raw key: the category label is a real translated string.
    expect(app.textOf(line)).toContain('Refresh the runner snapshot')
    expect(app.textOf(line)).toContain('Reminders')
    expect(app.textOf(line)).not.toContain('notifications.categories')
    app.unmount()
  })

  test('AC-12: the kind has no words of its own in the web, so the API title is what renders', () => {
    // "It shows the title of reminder_due, as for each kind without words of its own."
    for (const locale of [en, zh]) {
      expect(locale.te('notifications.kinds.reminder_due')).toBe(false)
    }
  })

  test('AC-13: the inbox words a late heartbeat with its name in English', async () => {
    const app = await mountInbox([row()], 'en')

    expect(app.text()).toContain('Heartbeat Database backup is late')
    app.unmount()
  })

  test('AC-13: the inbox words a failed heartbeat with its name in English', async () => {
    const app = await mountInbox([row({ id: 'n3', kind: 'heartbeat_failed', title: 'Heartbeat Database backup reported a failure' })], 'en')

    expect(app.text()).toContain('Heartbeat Database backup reported a failure')
    app.unmount()
  })

  test('AC-13: both kinds read in Chinese, with the name of the heartbeat', async () => {
    const app = await mountInbox([
      row(),
      row({ id: 'n3', kind: 'heartbeat_failed', title: 'Heartbeat Database backup reported a failure' }),
    ], 'zh')

    expect(app.text()).toContain('心跳 Database backup 已逾期未上报')
    expect(app.text()).toContain('心跳 Database backup 报告了失败')
    app.unmount()
  })

  test('AC-13: both locales word the two kinds with a name placeholder, and differently', () => {
    for (const locale of [en, zh]) {
      for (const kind of ['heartbeat_late', 'heartbeat_failed']) {
        const message = locale.t(`notifications.kinds.${kind}`, { name: 'X' })
        expect(locale.te(`notifications.kinds.${kind}`)).toBe(true)
        expect(message).toContain('X')
        expect(message.startsWith('notifications.')).toBe(false)
      }
    }
    expect(en.t('notifications.kinds.heartbeat_late', { name: 'X' })).not.toBe(zh.t('notifications.kinds.heartbeat_late', { name: 'X' }))
  })
})
