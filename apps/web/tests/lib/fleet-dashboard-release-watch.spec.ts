import { describe, expect, test } from '@jest/globals'
import { attentionLink, attentionMessage, renderText } from '~/lib/fleet-dashboard'
import type { AttentionItem } from '~/lib/fleet-dashboard-types'
import type { I18nText } from '~/lib/fleet-dashboard'
import { enI18n } from '../helpers/fleet-harness'

const { t, te } = enI18n()
const generatedAt = '2027-03-10T12:00:00.000Z'
const now = new Date('2027-03-10T12:00:10.000Z')
const item = (fields: Record<string, unknown>): AttentionItem => ({
  key: 'work_unreleased:r1', kind: 'work_unreleased', severity: 'warning', subjectType: 'repo', subjectId: 'r1',
  subjectName: 'acme/web', projectSlug: 'web', since: '2027-03-01T12:00:00.000Z', ...fields,
} as unknown as AttentionItem)
const words = (value: AttentionItem): string => {
  const message = attentionMessage(value, generatedAt, now)
  return [message.summary, ...message.details].filter((line): line is I18nText => line !== null).map((line) => renderText(line, t, te)).join(' ')
}

describe('release-watch attention (US-012)', () => {
  test('AC-1: unreleased work includes commit count, tag and age', () => {
    expect(words(item({ release: { commits: 14, tag: 'v0.7.0', url: 'https://github.com/acme/web/compare/v0.7.0...main' } })))
      .toBe('14 commits have waited for a release since v0.7.0. The oldest is from 9d ago.')
  })

  test('one commit is worded in the singular', () => {
    expect(words(item({ release: { commits: 1, tag: 'v0.7.0', url: 'https://github.com/acme/web/compare/v0.7.0...main' } })))
      .toBe('1 commit has waited for a release since v0.7.0. It is from 9d ago.')
  })

  test('AC-2: behind environment includes its version and latest tag', () => {
    expect(words(item({ kind: 'release_undeployed', subjectType: 'environment', subjectName: 'production of acme/web', environment: { state: 'behind', version: '0.6.0', tag: 'v0.7.0' } })))
      .toBe('Runs 0.6.0. The latest release is v0.7.0.')
  })

  test('AC-3: unread environment says its version could not be read', () => {
    expect(words(item({ kind: 'release_undeployed', subjectType: 'environment', environment: { state: 'unread', version: null, tag: 'v0.7.0' } })))
      .toBe('koda could not read a version from its address.')
  })

  test('AC-4: unknown environment state still needs attention', () => {
    expect(words(item({ kind: 'release_undeployed', subjectType: 'environment', environment: { state: 'unknown', version: null, tag: null } })))
      .toBe('Needs attention')
  })

  test('AC-5: repo links to its https comparison', () => {
    const url = 'https://github.com/acme/web/compare/v0.7.0...main'
    expect(attentionLink(item({ release: { commits: 14, tag: 'v0.7.0', url } }), 'global')).toBe(url)
  })

  test('AC-6: repo with an http comparison has no link', () => {
    expect(attentionLink(item({ release: { commits: 14, tag: 'v0.7.0', url: 'http://github.com/acme/web/compare/v0.7.0...main' } }), 'global')).toBeNull()
  })

  test('AC-7: environment links to Operator only in global scope', () => {
    const environment = item({ kind: 'release_undeployed', subjectType: 'environment', environment: { state: 'unread', version: null, tag: null } })
    expect(attentionLink(environment, 'global')).toBe('/admin/operator')
    expect(attentionLink(environment, 'project')).toBeNull()
  })
})
