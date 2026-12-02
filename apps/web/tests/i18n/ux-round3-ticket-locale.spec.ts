import { describe, expect, test } from '@jest/globals'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

describe('US-008 locale keys', () => {
  test('AC-9: English and Chinese provide deleted activity and status change copy', () => {
    for (const locale of [en, zh]) {
      expect(locale.home.activity.deleted).toBeTruthy()
      expect(locale.timeline.statusChange).toBeTruthy()
      expect(locale.tickets.fields.type).toBeTruthy()
    }
  })
})
