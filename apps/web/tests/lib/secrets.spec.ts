import { describe, expect, test } from '@jest/globals'
import {
  OFFERED_LEVELS,
  SECRET_NAME_MAX_LENGTH,
  deliversToJobs,
  nameProblem,
  offeredDeliveries,
  scopeOf,
} from '~/lib/secrets'
import type { SecretRow } from '~/lib/secrets'

const row = (over: Partial<SecretRow> = {}): SecretRow => ({
  id: 's1', scope: 'GLOBAL', projectId: null, repoId: null, name: 'API_TOKEN', level: 'LOW',
  deliveries: ['JOB_VARIABLE'], version: 1, storeId: 'main', disabled: false, createdById: 'u1',
  updatedById: 'u1', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', ...over,
})

describe('offered levels and deliveries', () => {
  test('offers LOW and STANDARD, and not HIGH', () => {
    expect(OFFERED_LEVELS).toEqual(['LOW', 'STANDARD'])
  })

  test('only a LOW secret is offered the job-variable delivery', () => {
    expect(offeredDeliveries('LOW')).toEqual(['JOB_VARIABLE'])
    expect(offeredDeliveries('STANDARD')).toEqual([])
    expect(offeredDeliveries('HIGH')).toEqual([])
  })
})

describe('scopeOf', () => {
  test('names the scope of a row', () => {
    expect(scopeOf(row())).toBe('global')
    expect(scopeOf(row({ scope: 'PROJECT', projectId: 'p1' }))).toBe('project')
    expect(scopeOf(row({ scope: 'REPO', projectId: 'p1', repoId: 'r1' }))).toBe('repo')
  })
})

describe('deliversToJobs', () => {
  test('is true only when the deliveries include JOB_VARIABLE', () => {
    expect(deliversToJobs(row())).toBe(true)
    expect(deliversToJobs(row({ deliveries: ['CI_SECRET', 'JOB_VARIABLE'] }))).toBe(true)
    expect(deliversToJobs(row({ deliveries: ['CI_SECRET'] }))).toBe(false)
    expect(deliversToJobs(row({ deliveries: [] }))).toBe(false)
  })
})

describe('nameProblem', () => {
  test('an empty or whitespace-only name is empty', () => {
    expect(nameProblem('')).toBe('empty')
    expect(nameProblem('   ')).toBe('empty')
  })

  test('a name of the maximum length passes and one more is too long', () => {
    expect(SECRET_NAME_MAX_LENGTH).toBe(128)
    expect(nameProblem('a'.repeat(128))).toBeNull()
    expect(nameProblem('a'.repeat(129))).toBe('tooLong')
  })

  test('applies no other name rule', () => {
    expect(nameProblem('not a variable name!')).toBeNull()
  })
})
