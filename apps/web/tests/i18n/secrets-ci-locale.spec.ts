/** The CI strings: both languages hold the same keys, and every word the API can answer has one. */
import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { webFile } from '../helpers/mount-sfc'
import { CI_SYNC_FAILURES, ciFailureReasonKey, failureKey } from '../../lib/ci-targets'
import type { CiTargetKind } from '../../lib/ci-targets'
import { DELIVERY_KEYS } from '../../lib/secrets'
import { ciTargetFormError, DESTINATION_TAKEN, REPO_NOT_FOUND } from '../../lib/secret-errors'
import { ApiError } from '../../composables/useApi'

const locale = (name: string) => JSON.parse(readFileSync(webFile('i18n', 'locales', `${name}.json`), 'utf8'))

function leaves(node: unknown, path: string): string[] {
  if (typeof node === 'string') return [path]
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) => leaves(value, `${path}.${key}`))
}
const at = (messages: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], messages)

const en = locale('en')
const zh = locale('zh')
const kinds: CiTargetKind[] = ['GITHUB_REPO', 'GITHUB_ENVIRONMENT', 'GITLAB_PROJECT']

describe('the API answers the web places beside a field', () => {
  const api = (name: string) => JSON.parse(readFileSync(webFile('..', 'api', 'src', 'i18n', name, 'fleet.json'), 'utf8'))

  test('are the API\'s own words, in both languages', () => {
    expect(DESTINATION_TAKEN).toEqual([api('en').secrets.targetTaken['409'], api('zh').secrets.targetTaken['409']])
    expect(REPO_NOT_FOUND).toEqual([api('en').repos['404'], api('zh').repos['404']])
  })

  test.each(['en', 'zh'])('%s refusal of a name that changes how CI jobs run belongs to the name', (name) => {
    const message = api(name).secrets.targetNameReserved['-2'].replace('{property}', 'name')
    const refusal = new ApiError(-2, message, undefined, 400)
    expect(ciTargetFormError(refusal, (key) => key)).toEqual({ field: 'name', message })
  })
})

describe('the CI strings', () => {
  test('are the same keys in both languages, each with its placeholders', () => {
    const keys = leaves(en.secrets.ci, 'secrets.ci')
    expect(leaves(zh.secrets.ci, 'secrets.ci')).toEqual(keys)
    const holes = (text: unknown) => (String(text).match(/\{\w+\}/g) ?? []).sort()
    for (const key of keys) expect([key, holes(at(zh, key))]).toEqual([key, holes(at(en, key))])
  })

  test.each([['en', en], ['zh', zh]])('%s words every failure on every forge', (_name, messages) => {
    for (const failure of [...CI_SYNC_FAILURES, null]) {
      for (const kind of kinds) expect(typeof at(messages, failureKey({ failure, kind }))).toBe('string')
    }
  })

  test.each([['en', en], ['zh', zh]])('%s words every failure for a person who may not change the secret', (name, messages) => {
    const asks = name === 'en' ? /Someone who can change this secret/ : /可更改此机密的人员/
    for (const failure of [...CI_SYNC_FAILURES, null]) {
      for (const kind of kinds) {
        const key = failureKey({ failure, kind }, false)
        const words = at(messages, key)
        expect([key, typeof words]).toEqual([key, 'string'])
        if (key.startsWith('secrets.ci.failuresForReaders.')) expect([key, asks.test(String(words))]).toEqual([key, true])
      }
    }
    expect(String(at(messages, 'secrets.ci.changedOutsideForReaders'))).toMatch(asks)
  })

  test.each([['en', en], ['zh', zh]])('%s has every word of both deliveries', (_name, messages) => {
    for (const keys of Object.values(DELIVERY_KEYS)) {
      for (const key of Object.values(keys)) {
        const found = at(messages, key)
        expect([key, found !== undefined]).toEqual([key, true])
      }
    }
  })
})

describe('the short failure reasons', () => {
  test.each([...CI_SYNC_FAILURES, 'gremlins', null])('%s has words in both languages', (failure) => {
    for (const locale of [en, zh]) {
      const words = ciFailureReasonKey(failure).split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], locale)
      expect(typeof words === 'string' && words !== '').toBe(true)
    }
  })
})
