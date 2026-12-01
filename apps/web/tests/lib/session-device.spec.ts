import { describe, expect, it, jest } from '@jest/globals'
import { describeSessionDevice, sessionDeviceLabel } from '~/lib/session-device'

const chromeMac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const firefoxWindows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'

describe('describeSessionDevice', () => {
  it('AC-1: parses Chrome on macOS', () => {
    expect(describeSessionDevice(chromeMac)).toEqual({ browser: 'Chrome', os: 'Mac OS' })
  })

  it('AC-2: parses Firefox on Windows', () => {
    expect(describeSessionDevice(firefoxWindows)).toEqual({ browser: 'Firefox', os: 'Windows' })
  })

  it('AC-3: returns null names for an unrecognized User-Agent', () => {
    expect(describeSessionDevice('koda-cli/1.0')).toEqual({ browser: null, os: null })
  })

  it('AC-4: returns null names for a null User-Agent', () => {
    expect(describeSessionDevice(null)).toEqual({ browser: null, os: null })
  })

  it("AC-5: returns null names for an empty User-Agent", () => {
    expect(describeSessionDevice('')).toEqual({ browser: null, os: null })
  })
})

describe('sessionDeviceLabel', () => {
  it('AC-6: translates the combined browser and OS with parameters', () => {
    const t = jest.fn((key: string, params?: Record<string, unknown>) => `${key}:${JSON.stringify(params)}`)
    const result = sessionDeviceLabel({ browser: 'Chrome', os: 'Mac OS' }, t)
    expect(t).toHaveBeenCalledWith('auth.account.sessions.device', { browser: 'Chrome', os: 'Mac OS' })
    expect(result).toBe('auth.account.sessions.device:{"browser":"Chrome","os":"Mac OS"}')
  })

  it('AC-7: returns the browser alone when the OS is absent', () => {
    const t = jest.fn((key: string) => key)
    expect(sessionDeviceLabel({ browser: 'Chrome', os: null }, t)).toBe('Chrome')
    expect(t).not.toHaveBeenCalled()
  })

  it('AC-8: returns the OS alone when the browser is absent', () => {
    const t = jest.fn((key: string) => key)
    expect(sessionDeviceLabel({ browser: null, os: 'Windows' }, t)).toBe('Windows')
    expect(t).not.toHaveBeenCalled()
  })

  it('AC-9: translates the unknown-device label when both values are absent', () => {
    const t = jest.fn((key: string) => key)
    expect(sessionDeviceLabel({ browser: null, os: null }, t)).toBe('auth.account.sessions.unknownDevice')
    expect(t).toHaveBeenCalledWith('auth.account.sessions.unknownDevice')
  })
})
