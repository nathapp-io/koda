import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { localeI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'
import type { NotificationCategory, NotificationPreferenceDto } from '~/lib/notification-types'

/**
 * operator-heartbeats-reminders US-011 AC-11 — the notification settings show the `REMINDERS`
 * category with its three boxes and its label in both languages.
 */
const page = webFile('pages', 'settings', 'notifications.vue')

const ITEMS: NotificationPreferenceDto[] = [
  { category: 'ASSIGNED', inApp: true, email: true, telegram: false },
  { category: 'MENTIONED', inApp: true, email: false, telegram: false },
  { category: 'WATCHED_ACTIVITY', inApp: false, email: true, telegram: false },
  { category: 'FLEET_NEEDS_YOU', inApp: true, email: true, telegram: true },
  { category: 'FLEET_HEALTH', inApp: true, email: false, telegram: true },
  { category: 'REMINDERS', inApp: true, email: true, telegram: true },
]

const en = localeI18n(enLocale as Record<string, unknown>)
const zh = localeI18n(zhLocale as Record<string, unknown>)

function mountSettings(locale: 'en' | 'zh') {
  const i18n = { ...(locale === 'zh' ? zh : en), locale: ref(locale) }
  const view = ref({ emailAvailable: true, emailEnabled: true, telegramConnected: true, items: [] as NotificationPreferenceDto[] })
  const fake = {
    view,
    pending: ref(false),
    setInApp: jest.fn(async (_category: NotificationCategory, _inApp: boolean) => undefined),
    setEmail: jest.fn(async (_category: NotificationCategory, _email: boolean) => undefined),
    setTelegram: jest.fn(async (_category: NotificationCategory, _telegram: boolean) => undefined),
    setEmailEnabled: jest.fn(async (_enabled: boolean) => undefined),
    load: jest.fn(async () => { view.value.items = ITEMS }),
  }
  const browser = {
    supported: ref(true), enabled: ref(false), permissionDenied: ref(false),
    toggle: jest.fn(async () => undefined),
  }
  const app = mountSfc(page, {
    components: uiStubs,
    alias: {
      '~/composables/useNotificationPreferences': { useNotificationPreferences: () => fake },
      '~/composables/useBrowserApprovalNotificationPreference': { useBrowserApprovalNotificationPreference: () => browser },
    },
    globals: { useI18n: () => i18n, useAppToast: () => toastRecorder(), definePageMeta: () => undefined },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const box = (testid: string) => app.one(`[data-testid="${testid}"]`)
  return { app, settle, box }
}

describe('/settings/notifications — the REMINDERS category (US-011 AC-11)', () => {
  test('AC-11: the page lists the REMINDERS row with its three boxes, labelled in English', async () => {
    const p = mountSettings('en')
    await p.settle()

    expect(p.app.find('[data-testid="notification-pref-REMINDERS"]')).toHaveLength(1)
    expect(p.app.find('[data-testid="notification-pref-email-REMINDERS"]')).toHaveLength(1)
    expect(p.app.find('[data-testid="notification-pref-telegram-REMINDERS"]')).toHaveLength(1)
    expect(p.app.text()).toContain(en.t('notifications.categories.REMINDERS.label'))
    expect(p.app.text()).toContain(en.t('notifications.categories.REMINDERS.description'))
    p.app.unmount()
  })

  test('AC-11: the same row reads in Chinese', async () => {
    const p = mountSettings('zh')
    await p.settle()

    expect(p.app.find('[data-testid="notification-pref-REMINDERS"]')).toHaveLength(1)
    expect(p.app.text()).toContain(zh.t('notifications.categories.REMINDERS.label'))
    expect(p.app.text()).toContain(zh.t('notifications.categories.REMINDERS.description'))
    p.app.unmount()
  })

  test('AC-11: both locales word the category, and not in the same words', () => {
    for (const locale of [en, zh]) {
      const label = locale.t('notifications.categories.REMINDERS.label')
      const description = locale.t('notifications.categories.REMINDERS.description')
      expect(label.startsWith('notifications.')).toBe(false)
      expect(description.startsWith('notifications.')).toBe(false)
    }
    expect(en.t('notifications.categories.REMINDERS.label')).not.toBe(zh.t('notifications.categories.REMINDERS.label'))
  })
})
