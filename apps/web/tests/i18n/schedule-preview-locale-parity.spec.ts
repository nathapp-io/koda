import { describe, expect, test } from '@jest/globals'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

describe('schedule preview translations', () => {
  test('AC-9: English and Chinese define the preview heading and error keys used by the dialog', () => {
    for (const locale of [en, zh]) {
      expect(locale.fleet.schedules.form.previewHeading).toEqual(expect.any(String))
      expect(locale.fleet.schedules.form.previewError).toEqual(expect.any(String))
    }
  })
})
