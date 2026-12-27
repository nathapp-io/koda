import { describe, expect, test } from '@jest/globals'
import {
  OFFERED_LEVELS,
  SECRET_NAME_MAX_LENGTH,
  delivers,
  hostProblem,
  maskHostsToSend,
  nameProblem,
  offeredDeliveries,
  parseHostLines,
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

  test('Low offers only the job variable, Standard masking and the CI secret, High nothing', () => {
    expect(offeredDeliveries('LOW')).toEqual(['JOB_VARIABLE'])
    expect(offeredDeliveries('STANDARD')).toEqual(['MASKED_VARIABLE', 'CI_SECRET'])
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

describe('delivers', () => {
  test('is true only when the deliveries include the one asked about', () => {
    expect(delivers(row(), 'JOB_VARIABLE')).toBe(true)
    expect(delivers(row({ deliveries: ['CI_SECRET', 'JOB_VARIABLE'] }), 'JOB_VARIABLE')).toBe(true)
    expect(delivers(row({ deliveries: ['CI_SECRET'] }), 'JOB_VARIABLE')).toBe(false)
    expect(delivers(row({ deliveries: ['CI_SECRET'] }), 'CI_SECRET')).toBe(true)
    expect(delivers(row({ deliveries: [] }), 'CI_SECRET')).toBe(false)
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

describe('parseHostLines', () => {
  test('takes one host per line, trimmed, lower-cased, without empty lines', () => {
    expect(parseHostLines(' API.Example.com \r\n\n  \nfiles.example.com\n')).toEqual(['api.example.com', 'files.example.com'])
    expect(parseHostLines(' \n ')).toEqual([])
  })
})

describe('maskHostsToSend', () => {
  const masked = row({ level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'] })

  test('empties the hosts when masking goes and says nothing about them otherwise', () => {
    expect(maskHostsToSend(masked, ['MASKED_VARIABLE', 'CI_SECRET'])).toBeUndefined()
    expect(maskHostsToSend(masked, ['CI_SECRET'])).toEqual([])
    expect(maskHostsToSend(row({ level: 'STANDARD', deliveries: [] }), ['CI_SECRET'])).toBeUndefined()
  })
})

describe('hostProblem', () => {
  test.each([
    'https://api.example.com', 'api.example.com/v1', 'api.example.com:443', '*.example.com', 'api example.com', 'localhost', '10.0.0.1',
  ])('names %s as not a plain host name', (host) => {
    expect(hostProblem(['ok.example.com', host])).toEqual({ kind: 'notHost', host })
  })

  test('names a repeated host, and counts past ten', () => {
    expect(hostProblem(['a.example.com', 'b.example.com', 'a.example.com'])).toEqual({ kind: 'repeated', host: 'a.example.com' })
    const many = Array.from({ length: 11 }, (_, index) => `h${index}.example.com`)
    expect(hostProblem(many)).toEqual({ kind: 'tooMany' })
    expect(hostProblem(many.slice(0, 10))).toBeNull()
  })

  test('names the first bad line', () => {
    expect(hostProblem(['nodot', 'a/b'])).toEqual({ kind: 'notHost', host: 'nodot' })
  })

  test('leaves the finer rules to the API', () => {
    expect(hostProblem(['-api.example.com', 'api.example.com.', 'api_1.example.com'])).toBeNull()
  })
})
