/** The web's copy of the job variable name rule, held to the API's own lists. */
import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { webFile } from '../helpers/mount-sfc'
import {
  ALLOWED_JOB_VARIABLE_NAMES,
  RESERVED_JOB_VARIABLE_NAMES,
  RESERVED_JOB_VARIABLE_PREFIXES,
  RESERVED_JOB_VARIABLE_SUFFIXES,
  mayBeJobVariable,
} from '../../lib/job-variable-names'

const api = readFileSync(webFile('..', 'api', 'src', 'fleet', 'secrets', 'secret.domain.ts'), 'utf8')

function apiList(name: string): string[] {
  const body = new RegExp(`export const ${name}: readonly string\\[\\] = \\[([^\\]]*)\\]`).exec(api)?.[1] ?? ''
  return [...body.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '')
}

describe('the job variable name rule', () => {
  test.each([
    ['RESERVED_JOB_VARIABLE_NAMES', RESERVED_JOB_VARIABLE_NAMES],
    ['RESERVED_JOB_VARIABLE_PREFIXES', RESERVED_JOB_VARIABLE_PREFIXES],
    ['RESERVED_JOB_VARIABLE_SUFFIXES', RESERVED_JOB_VARIABLE_SUFFIXES],
    ['ALLOWED_JOB_VARIABLE_NAMES', ALLOWED_JOB_VARIABLE_NAMES],
  ])('%s is the list the API holds', (name, list) => {
    expect(apiList(name).length).toBeGreaterThan(0)
    expect(list).toEqual(apiList(name))
  })

  test.each(['API_KEY', 'KODA_API_KEY', 'DATABASE_URL'])('allows %s', (name) => {
    expect(mayBeJobVariable(name)).toBe(true)
  })

  test.each(['PATH', 'github_token', 'KODA_X', 'OPENAI_BASE_URL', '1BAD', 'A-B'])('refuses %s', (name) => {
    expect(mayBeJobVariable(name)).toBe(false)
  })
})
