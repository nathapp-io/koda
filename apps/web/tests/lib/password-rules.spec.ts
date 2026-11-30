import { test, expect } from '@jest/globals'
import { passwordRuleChecks } from '~/lib/password-rules'

test('AC-1 all five password rules pass', () => {
  expect(passwordRuleChecks('Abcdef1!')).toEqual({ length: true, lower: true, upper: true, digit: true, symbol: true })
})

test('AC-2 abc meets only lowercase', () => {
  expect(passwordRuleChecks('abc')).toEqual({ length: false, lower: true, upper: false, digit: false, symbol: false })
})

test('AC-3 uppercase password meets only length and uppercase', () => {
  expect(passwordRuleChecks('ABCDEFGH')).toEqual({ length: true, lower: false, upper: true, digit: false, symbol: false })
})
