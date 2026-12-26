import { describe, expect, test } from '@jest/globals'
import { CI_SYNC_FAILURES, countParts, failedRows, failureKey, forgeOf, isRetrying, isWaiting, liveCount, totalCount, whereText } from '../../lib/ci-targets'
import type { CiTargetRow } from '../../lib/ci-targets'
import type { CiTargetCounts } from '../../lib/secrets'

const counts = (overrides: Partial<CiTargetCounts> = {}): CiTargetCounts => ({ synced: 0, pending: 0, failed: 0, off: 0, removing: 0, ...overrides })
const target = (overrides: Partial<CiTargetRow> = {}): CiTargetRow => ({
  id: 't1', repoId: 'r1', repo: 'acme/app', kind: 'GITHUB_REPO', environment: '', name: 'NPM_TOKEN', protected: false,
  replaceExisting: false, state: 'synced', version: 1, syncedAt: null, failure: null, failureTemporary: null,
  failedAt: null, changedOutside: null, createdAt: '2026-01-01T00:00:00Z', ...overrides,
})

describe('countParts', () => {
  test('failed first, then pending, then synced', () => {
    expect(countParts(counts({ synced: 2, pending: 3, failed: 1, off: 4, removing: 5 }))).toEqual([['failed', 1], ['pending', 3], ['synced', 2], ['removing', 5]])
  })

  test('off appears only when nothing else does; removing always does', () => {
    expect(countParts(counts({ off: 2, removing: 1 }))).toEqual([['off', 2], ['removing', 1]])
    expect(countParts(counts({ synced: 1, off: 2 }))).toEqual([['synced', 1]])
  })

  test('no targets, or no counts at all, is empty', () => {
    expect(countParts(counts())).toEqual([])
    expect(countParts(undefined)).toEqual([])
  })
})

describe('the totals', () => {
  test('live leaves out what is being removed', () => {
    expect(liveCount(counts({ synced: 1, pending: 1, failed: 1, off: 1, removing: 7 }))).toBe(4)
    expect(totalCount(counts({ removing: 2 }))).toBe(2)
    expect(liveCount(undefined)).toBe(0)
  })
})

describe('failureKey', () => {
  test('every failure word has its own sentence', () => {
    for (const failure of CI_SYNC_FAILURES) expect(failureKey(target({ failure }))).toContain(`secrets.ci.failures.${failure}`)
  })

  test('GitHub names the permission of the kind, and words a refused token apart from GitLab', () => {
    expect(failureKey(target({ failure: 'permission_missing' }))).toBe('secrets.ci.failures.permission_missing.GITHUB_REPO')
    expect(failureKey(target({ failure: 'permission_missing', kind: 'GITHUB_ENVIRONMENT' }))).toBe('secrets.ci.failures.permission_missing.GITHUB_ENVIRONMENT')
    expect(failureKey(target({ failure: 'permission_missing', kind: 'GITLAB_PROJECT' }))).toBe('secrets.ci.failures.permission_missing.GITLAB_PROJECT')
    expect(failureKey(target({ failure: 'token_invalid' }))).toBe('secrets.ci.failures.token_invalid.github')
    expect(failureKey(target({ failure: 'token_invalid', kind: 'GITLAB_PROJECT' }))).toBe('secrets.ci.failures.token_invalid.gitlab')
  })

  test('a person who may not change the secret is told who must act', () => {
    expect(failureKey(target({ failure: 'token_missing', kind: 'GITLAB_PROJECT' }), false)).toBe('secrets.ci.failuresForReaders.token_missing')
    expect(failureKey(target({ failure: 'permission_missing' }), false)).toBe('secrets.ci.failuresForReaders.permission_missing.GITHUB_REPO')
    expect(failureKey(target({ failure: null }), false)).toBe('secrets.ci.failuresForReaders.unknown')
    expect(failureKey(target({ failure: 'project_deleted' }), false)).toBe('secrets.ci.failuresForReaders.project_deleted')
    // These ask nothing of anybody.
    expect(failureKey(target({ failure: 'provider_error' }), false)).toBe('secrets.ci.failures.provider_error')
    expect(failureKey(target({ failure: 'already_exists' }), false)).toBe('secrets.ci.failures.already_exists')
  })

  test('an unknown word gets the general sentence', () => {
    expect(failureKey(target({ failure: 'brand_new' as never }))).toBe('secrets.ci.failures.unknown')
  })
})

describe('isWaiting', () => {
  test.each([
    [{ state: 'pending' as const }, true],
    [{ state: 'removing' as const }, true],
    [{ state: 'failed' as const, failure: 'already_exists' as const, replaceExisting: true }, true],
    [{ state: 'failed' as const, failure: 'already_exists' as const }, false],
    [{ state: 'synced' as const }, false],
    [{ state: 'off' as const }, false],
  ])('%o waits: %s', (fields, waiting) => {
    expect(isWaiting(target(fields))).toBe(waiting)
  })
})

test('the forge follows the kind', () => {
  expect(forgeOf('GITLAB_PROJECT')).toBe('GitLab')
  expect(forgeOf('GITHUB_ENVIRONMENT')).toBe('GitHub')
})

describe('whereText', () => {
  const t = (key: string, named?: Record<string, unknown>): string => (named ? `${named.repo} [${named.place}]` : key)

  test.each([
    [{ kind: 'GITHUB_REPO' as const }, 'acme/app [secrets.ci.place.repository]'],
    [{ kind: 'GITHUB_ENVIRONMENT' as const, environment: 'production' }, 'acme/app [production]'],
    [{ kind: 'GITLAB_PROJECT' as const, environment: '*', protected: true }, 'acme/app [secrets.ci.place.protected]'],
    [{ kind: 'GITLAB_PROJECT' as const, environment: '*' }, 'acme/app [secrets.ci.place.all]'],
  ])('%o is %s', (fields, text) => {
    expect(whereText(t, { repo: 'acme/app', environment: '', protected: false, ...fields })).toBe(text)
  })
})

describe('retrying after a sync', () => {
  const failed = target({ state: 'failed', failure: 'provider_error', failedAt: '2026-01-01T00:00:00Z' })
  const before = failedRows([failed, target({ id: 't2' })])

  test('only rows with a failure are followed', () => {
    expect(Object.keys(before)).toEqual(['t1'])
  })

  test('a row is retrying until it has a newer failure or another state', () => {
    expect(isRetrying(failed, before)).toBe(true)
    expect(isRetrying({ ...failed, failedAt: '2026-01-01T00:00:05Z' }, before)).toBe(false)
    expect(isRetrying(target(), before)).toBe(false)
    expect(isRetrying({ ...failed, state: 'removing' }, before)).toBe(false)
    expect(isRetrying(target({ id: 't2' }), before)).toBe(false)
  })
})

test('the refusal of a token without the api scope is a word this web knows', () => {
  expect(CI_SYNC_FAILURES).toContain('token_scope_missing')
})
