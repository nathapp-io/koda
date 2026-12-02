import { describe, test } from '@jest/globals'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

describe('US-011 locale keys', () => {
  test('English and Chinese define every new Code Intel, SLO, roles and KB string', () => {
    const keys = [
      ['kb', 'scopeNote'],
      ['codeIntel', 'status', 'symbols'], ['codeIntel', 'status', 'notIndexed'], ['codeIntel', 'status', 'lastIndexed'],
      ['slos', 'target'], ['slos', 'outcome', 'met'], ['slos', 'outcome', 'missed'], ['slos', 'outcome', 'noData'], ['slos', 'outcome', 'noTarget'],
      ['admin', 'roles', 'table', 'members'],
    ] as const
    for (const key of keys) {
      const valueAt = (obj: unknown) => key.reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part], obj)
      if (!valueAt(en)) throw new Error(`missing en ${key.join('.')}`)
      if (!valueAt(zh)) throw new Error(`missing zh ${key.join('.')}`)
    }
  })
})
