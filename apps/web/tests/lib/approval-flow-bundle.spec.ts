import { describe, expect, test } from '@jest/globals'
import { flowBundleSummaryOf, flowBundleThreadPath } from '../../lib/approval-flow-bundle'

const SHA = '51a23ecc0123456789abcdef0123456789abcdef'

const valid = () => ({
  kind: 'flowBundle',
  threadId: 't1',
  totalCostCapUsd: '2.0000',
  repos: [
    { repo: 'nathapp-io/a', feature: 'f4rc-a', specSha: SHA, costCapUsd: '1' },
    { repo: 'nathapp-io/b', feature: 'f4rc-b', specSha: SHA, costCapUsd: '1.5' },
  ],
})

describe('flowBundleSummaryOf', () => {
  test('reads every repo row, the total and the thread id', () => {
    expect(flowBundleSummaryOf(valid())).toEqual({
      threadId: 't1',
      total: '$2.00',
      roles: null,
      rows: [
        { repo: 'nathapp-io/a', branch: 'feat/f4rc-a', shortSha: '51a23ecc0123', cap: '$1.00', tickets: null },
        { repo: 'nathapp-io/b', branch: 'feat/f4rc-b', shortSha: '51a23ecc0123', cap: '$1.50', tickets: null },
      ],
    })
  })

  test('#849: a row carries its tickets, and an unreadable list reads as unknown', () => {
    const withTickets = (tickets: unknown) => flowBundleSummaryOf({ ...valid(), repos: [{ ...valid().repos[0], tickets }] })?.rows[0]?.tickets
    expect(withTickets(['KEY-1', 'KEY-2'])).toEqual(['KEY-1', 'KEY-2'])
    expect(withTickets([])).toEqual([])
    expect(withTickets([1])).toBeNull()
  })

  test.each([
    ['null', null],
    ['a string', 'flowBundle'],
    ['an array', []],
    ['another kind', { ...valid(), kind: 'other' }],
    ['no kind', { threadId: 't1' }],
    ['a missing thread id', { ...valid(), threadId: undefined }],
    ['a non-numeric total', { ...valid(), totalCostCapUsd: 'lots' }],
    ['repos that is not an array', { ...valid(), repos: {} }],
    ['an empty repo list', { ...valid(), repos: [] }],
    ['a repo row that is not an object', { ...valid(), repos: ['x'] }],
    ['a repo row missing its feature', { ...valid(), repos: [{ repo: 'a/b', specSha: SHA, costCapUsd: '1' }] }],
    ['a repo row with a numeric cap', { ...valid(), repos: [{ repo: 'a/b', feature: 'f', specSha: SHA, costCapUsd: 1 }] }],
  ])('returns null for %s', (_name, details) => {
    expect(flowBundleSummaryOf(details)).toBeNull()
  })

  test('A-M1: reads the reviewer and supervisor roles; an unreadable roles value is dropped, not the summary', () => {
    const roles = { reviewer: 'acp:claude', supervisor: 'native:fast' }
    expect(flowBundleSummaryOf({ ...valid(), roles })?.roles).toEqual(roles)
    expect(flowBundleSummaryOf({ ...valid(), roles: { reviewer: 'x' } })?.roles).toBeNull()
    expect(flowBundleSummaryOf({ ...valid(), roles: 'x' })?.roles).toBeNull()
  })

  test('one bad row drops the whole summary', () => {
    const details = valid()
    details.repos = [...details.repos, { repo: '', feature: 'f', specSha: SHA, costCapUsd: '1' }]
    expect(flowBundleSummaryOf(details)).toBeNull()
  })
})

describe('flowBundleThreadPath', () => {
  test('builds the thread page route from the slug', () => {
    expect(flowBundleThreadPath('proj', 't1')).toBe('/proj/threads/t1')
  })

  test.each([[null], [undefined], ['']])('is null without a slug (%s)', (slug) => {
    expect(flowBundleThreadPath(slug, 't1')).toBeNull()
  })
})
