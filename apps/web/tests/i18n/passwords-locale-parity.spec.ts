import { test, expect } from '@jest/globals'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

test('AC-11 account and navigation keys exist in both locales', () => {
  const locales = [en, zh] as unknown as Array<{ auth: { account: Record<string, string | Record<string, string>> }; nav: { account: string } }>
  const keys = ['pageTitle', 'passwordTab', 'twoFactorTab', 'passkeysTab', 'profileTitle', 'email', 'displayName', 'nameRequired', 'nameTooLong', 'saveProfile', 'profileUpdated', 'title', 'currentPassword', 'newPassword', 'confirmNewPassword', 'currentRequired', 'minimum', 'rulesTitle', 'rulesUnmet', 'ruleMet', 'ruleNotMet', 'rules', 'mismatch', 'currentPasswordWrong', 'success', 'submit', 'sessions', 'passkeys']
  for (const locale of locales) {
    expect(Object.keys(locale.auth.account).sort()).toEqual([...keys].sort())
    for (const key of keys.filter(key => key !== 'rules')) expect(locale.auth.account[key]).toBeTruthy()
    const rules = locale.auth.account.rules as Record<string, string>
    expect(Object.keys(rules).sort()).toEqual(['length', 'lower', 'upper', 'digit', 'symbol'].sort())
    for (const value of Object.values(rules)) expect(value).toBeTruthy()
    expect(locale.nav.account).toBeTruthy()
  }
})


test('AC-13 forgot and reset keys are present in both locales', () => {
  const locales = [en, zh] as unknown as Array<{ auth: Record<string, Record<string, string>> }>
  for (const group of ['forgot', 'reset']) {
    expect(locales[0].auth[group]).toBeDefined()
    expect(Object.keys(locales[0].auth[group]).length).toBeGreaterThan(0)
    expect(Object.keys(locales[0].auth[group]).sort()).toEqual(Object.keys(locales[1].auth[group]).sort())
    for (const locale of locales) for (const value of Object.values(locale.auth[group])) expect(value).toBeTruthy()
  }
})
