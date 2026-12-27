import { describe, expect, test } from '@jest/globals'
import { jobReasonKey, maskedNotice } from '~/lib/fleet-job-reasons'

describe('jobReasonKey (R3-30 internal runner reasons)', () => {
  test('a restart that ended a thread session maps to its plain-copy key', () => {
    expect(jobReasonKey('readopt rejected: thread session ended by a runner restart')).toBe('fleet.jobs.reasons.readopt.threadSessionEnded')
  })

  test('each known runner detail has its own key', () => {
    expect(jobReasonKey('readopt rejected: config job interrupted by a runner restart')).toBe('fleet.jobs.reasons.readopt.configInterrupted')
    expect(jobReasonKey('readopt rejected: no process recorded')).toBe('fleet.jobs.reasons.readopt.noProcess')
    expect(jobReasonKey('readopt rejected: run id mismatch')).toBe('fleet.jobs.reasons.readopt.runIdMismatch')
    expect(jobReasonKey('readopt rejected: stale heartbeat')).toBe('fleet.jobs.reasons.readopt.staleHeartbeat')
    expect(jobReasonKey('readopt rejected: process gone')).toBe('fleet.jobs.reasons.readopt.processGone')
  })

  test('an unknown readopt detail still gets the generic readopt copy', () => {
    expect(jobReasonKey('readopt rejected: something new')).toBe('fleet.jobs.reasons.readopt.other')
  })

  test('words the three variable reasons and leaves others', () => {
    expect(jobReasonKey('job variables: timeout')).toBe('fleet.jobs.reasons.variables.timeout')
    expect(jobReasonKey('job variables: secret store unavailable')).toBe('fleet.jobs.reasons.variables.storeUnavailable')
    expect(jobReasonKey('job variables: too many or too large')).toBe('fleet.jobs.reasons.variables.limit')
    expect(jobReasonKey('job variables: something else')).toBeNull()
  })

  test.each(['spawn failed: ', 'fix spawn failed: '])('words the variable reasons of a job stored behind "%s"', (prefix) => {
    expect(jobReasonKey(`${prefix}job variables: timeout`)).toBe('fleet.jobs.reasons.variables.timeout')
    expect(jobReasonKey(`${prefix}job variables: secret store unavailable`)).toBe('fleet.jobs.reasons.variables.storeUnavailable')
    expect(jobReasonKey(`${prefix}job variables: too many or too large`)).toBe('fleet.jobs.reasons.variables.limit')
  })

  test('a failed spawn for another cause stays as it is', () => {
    expect(jobReasonKey('spawn failed: git token: none')).toBeNull()
    expect(jobReasonKey('spawn failed: ')).toBeNull()
  })

  test('reasons that are not internal stay as they are', () => {
    expect(jobReasonKey('budget exceeded')).toBeNull()
    expect(jobReasonKey('assign rejected: no capacity')).toBeNull()
    expect(jobReasonKey(null)).toBeNull()
    expect(jobReasonKey(undefined)).toBeNull()
    expect(jobReasonKey('')).toBeNull()
  })
})

describe('masked variables', () => {
  test.each(['open_network', 'no_helper', 'nax_version', 'external_agent', 'repository_masks'])('words a %s notice and reads its names', (reason) => {
    const line = `masked variables withheld: ${reason} (API_KEY, OTHER_KEY)`
    expect(jobReasonKey(line)).toBe(`fleet.jobs.reasons.masked.${reason}`)
    expect(maskedNotice(line)).toEqual({ key: `fleet.jobs.reasons.masked.${reason}`, names: 'API_KEY, OTHER_KEY' })
  })

  test('leaves a notice with an unknown reason as it is', () => {
    expect(jobReasonKey('masked variables withheld: something_new (API_KEY)')).toBeNull()
    expect(jobReasonKey('masked variables withheld: constructor (API_KEY)')).toBeNull()
    expect(maskedNotice('started')).toBeNull()
  })

  test.each(['', 'spawn failed: ', 'fix spawn failed: '])('words the three failures behind "%s"', (prefix) => {
    expect(jobReasonKey(`${prefix}masked variables: secret store unavailable`)).toBe('fleet.jobs.reasons.variables.maskedUnavailable')
    expect(jobReasonKey(`${prefix}masked variables: value not usable`)).toBe('fleet.jobs.reasons.variables.maskedNotUsable')
    expect(jobReasonKey(`${prefix}masked variables: timeout`)).toBe('fleet.jobs.reasons.variables.maskedTimeout')
  })

  test.each(['', 'spawn failed: ', 'fix spawn failed: '])('words a config that nax could not read behind "%s"', (prefix) => {
    expect(jobReasonKey(`${prefix}masked variables: nax config not readable`)).toBe('fleet.jobs.reasons.variables.maskedConfigUnreadable')
  })
})
