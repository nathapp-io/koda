import { UAParser } from 'ua-parser-js'

export interface SessionDevice {
  browser: string | null
  os: string | null
}

export function describeSessionDevice(userAgent: string | null): SessionDevice {
  if (!userAgent) return { browser: null, os: null }

  const result = new UAParser(userAgent).getResult()
  return {
    browser: result.browser.name ?? null,
    os: result.os.name ?? null,
  }
}

export function sessionDeviceLabel(
  device: SessionDevice,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  if (device.browser && device.os) {
    return t('auth.account.sessions.device', { browser: device.browser, os: device.os })
  }
  return device.browser ?? device.os ?? t('auth.account.sessions.unknownDevice')
}
