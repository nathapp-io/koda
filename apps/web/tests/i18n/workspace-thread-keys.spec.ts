import { describe, expect, test } from '@jest/globals'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

/**
 * US-005 AC-15 (fleet S5b 1d): the four keys the personal thread pages and the sidebar link read.
 * Both locales must define them, because `used-keys-exist.spec.ts` only proves a key exists in the
 * locales — it cannot prove the Chinese copy was written.
 */
const REQUIRED = [
  'nav.myThreads',
  'fleet.threads.workspace.title',
  'fleet.threads.workspace.homeProject',
  'fleet.threads.workspace.homeAutomatic',
  'fleet.threads.workspace.emptyHint',
] as const

function lookup(messages: unknown, key: string): unknown {
  return key
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages)
}

describe('US-005 AC-15: the workspace thread i18n keys', () => {
  test.each(REQUIRED)('en.json and zh.json both define %s', (key) => {
    for (const locale of [en, zh]) {
      const value = lookup(locale, key)
      expect(typeof value).toBe('string')
      expect((value as string).trim().length).toBeGreaterThan(0)
    }
  })
})

describe('R3-24: the personal list is named for what it holds', () => {
  test('the sidebar link and page title say workspace threads, not all threads', () => {
    expect(lookup(en, 'nav.myThreads')).toBe('My workspace threads')
    expect(lookup(en, 'fleet.threads.workspace.title')).toBe('My workspace threads')
  })
})

/**
 * R3-23 (US-010 AC-11): the Closed tab's label and its empty state. Both locales must carry real copy —
 * fleet-locale-parity only proves en and zh have the same keys, not that the Chinese one was written.
 */
const CLOSED_TAB_KEYS = ['fleet.threads.list.closed', 'fleet.threads.list.emptyClosed'] as const

describe('US-010 AC-11: the thread list Closed tab i18n keys', () => {
  test.each(CLOSED_TAB_KEYS)('en.json and zh.json both define %s', (key) => {
    for (const locale of [en, zh]) {
      const value = lookup(locale, key)
      expect(typeof value).toBe('string')
      expect((value as string).trim().length).toBeGreaterThan(0)
    }
  })

  test('the Chinese copy is Chinese, not the English source', () => {
    for (const key of CLOSED_TAB_KEYS) {
      expect(lookup(zh, key)).not.toBe(lookup(en, key))
      expect(String(lookup(zh, key))).toMatch(/[\u4e00-\u9fff]/)
    }
  })
})
