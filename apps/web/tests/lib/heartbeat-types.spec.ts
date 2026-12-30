import { describe, expect, test } from '@jest/globals'
import { heartbeatLine, parseAmount, splitDuration, toSec } from '~/lib/heartbeat-types'

/**
 * US-010: the line an operator adds to a script, and the unit arithmetic the heartbeat form uses
 * to turn what was typed (a number and a unit) into the seconds the API stores.
 */
describe('heartbeatLine (US-010 AC-6)', () => {
  test('AC-6: ends with the ping route of the origin and sends the token in X-Heartbeat-Token', () => {
    const line = heartbeatLine('https://koda.example.com', 'kh_x')
    expect(line.endsWith('"https://koda.example.com/api/heartbeats/ping?exit=$?"')).toBe(true)
    expect(line).toContain("-H 'X-Heartbeat-Token: kh_x'")
    expect(line).toBe(
      "your-command; curl -fsS -m 10 --retry 5 --retry-connrefused -X POST -H 'X-Heartbeat-Token: kh_x' \"https://koda.example.com/api/heartbeats/ping?exit=$?\"",
    )
  })

  test('a trailing slash on the origin does not double the one before the route', () => {
    expect(heartbeatLine('https://koda.example.com/', 'kh_x'))
      .toBe(heartbeatLine('https://koda.example.com', 'kh_x'))
  })

  test('the token is quoted inside its header, never left bare', () => {
    expect(heartbeatLine('http://localhost:3101', 'kh_abc')).toContain("-H 'X-Heartbeat-Token: kh_abc'")
  })
})

describe('the seconds of a typed amount (US-010 AC-3)', () => {
  test('one day is 86400 seconds and two hours are 7200', () => {
    expect(toSec(1, 'days')).toBe(86_400)
    expect(toSec(2, 'hours')).toBe(7_200)
  })

  test('one minute is 60 seconds', () => {
    expect(toSec(1, 'minutes')).toBe(60)
    expect(toSec(5, 'minutes')).toBe(300)
    expect(toSec(366, 'days')).toBe(31_622_400)
  })

  test('a stored interval is shown again in the largest unit that divides it exactly', () => {
    expect(splitDuration(86_400)).toEqual({ amount: 1, unit: 'days' })
    expect(splitDuration(7_200)).toEqual({ amount: 2, unit: 'hours' })
    expect(splitDuration(300)).toEqual({ amount: 5, unit: 'minutes' })
    // 90 000 s is 25 hours: days do not divide it, hours do.
    expect(splitDuration(90_000)).toEqual({ amount: 25, unit: 'hours' })
  })
})

describe('parseAmount', () => {
  test('a whole positive number is read, anything else is not', () => {
    expect(parseAmount('4')).toBe(4)
    expect(parseAmount(' 12 ')).toBe(12)
    expect(parseAmount('')).toBeNull()
    expect(parseAmount('0')).toBeNull()
    expect(parseAmount('-3')).toBeNull()
    expect(parseAmount('2.5')).toBeNull()
    expect(parseAmount('four')).toBeNull()
  })
})
