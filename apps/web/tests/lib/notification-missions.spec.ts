import { describe, expect, test } from '@jest/globals'
import { humanizeCode } from '~/lib/humanize-code'
import { notificationDetail, notificationText } from '~/lib/notifications'
import type { NotificationDto } from '~/lib/notification-types'
import { localeI18n } from '../helpers/fleet-harness'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

const base: NotificationDto = {
  id: 'n1', category: 'FLEET_NEEDS_YOU', kind: 'mission_items', title: 'Mission notice', body: 'Please review these items.',
  link: '/acme/missions/m1', params: { missionId: 'm1', mission: 'Demo mission', count: 2, text: 'Two questions' },
  projectId: 'p1', actorId: null, readAt: null, resolvedAt: null, createdAt: '2026-10-08T00:00:00.000Z',
}

describe('mission notification words', () => {
  test('AC-1 returns a localized mission name for every notice kind', () => {
    const kinds = ['mission_items', 'mission_paused', 'mission_stopped', 'mission_completed', 'mission_merged', 'mission_to_merge', 'mission_budget']
    for (const locale of [en, zh]) {
      const i18n = localeI18n(locale)
      for (const kind of kinds) {
        expect(notificationText({ ...base, kind }, i18n)).toContain('Demo mission')
      }
    }
  })

  test('AC-2 interpolates item count', () => {
    expect(notificationText(base, localeI18n(en))).toContain('2')
  })

  test('AC-3 combines checkpoint failure words and detail', () => {
    const result = notificationDetail({ ...base, kind: 'mission_paused', params: { missionId: 'm1', mission: 'Demo', reason: 'checkpoint_failed', detail: 'ci did not finish' } }, localeI18n(en))
    expect(result).toBe(`${en.fleet.missions.stopReason.checkpoint_failed}: ci did not finish`)
  })

  test('AC-4 returns only the translated reason when detail is empty', () => {
    const result = notificationDetail({ ...base, kind: 'mission_stopped', params: { missionId: 'm1', mission: 'Demo', reason: 'red_phases', detail: '' } }, localeI18n(en))
    expect(result).toBe(en.fleet.missions.stopReason.red_phases)
  })

  test('AC-5 returns detail alone when reason is empty', () => {
    expect(notificationDetail({ ...base, kind: 'mission_paused', params: { missionId: 'm1', mission: 'Demo', reason: '', detail: 'daily cap reached' } }, localeI18n(en))).toBe('daily cap reached')
  })

  test('AC-6 humanizes an unknown reason', () => {
    expect(notificationDetail({ ...base, kind: 'mission_stopped', params: { missionId: 'm1', mission: 'Demo', reason: 'some_new_reason', detail: '' } }, localeI18n(en))).toBe(humanizeCode('some_new_reason'))
  })

  test('AC-7 preserves the API body for item notices', () => {
    expect(notificationDetail(base, localeI18n(en))).toBe(base.body)
  })

  test('AC-8 names missions in both category descriptions', () => {
    expect(en.notifications.categories.FLEET_NEEDS_YOU.description.toLowerCase()).toContain('mission')
    expect(zh.notifications.categories.FLEET_NEEDS_YOU.description).toContain('任务')
  })
})
