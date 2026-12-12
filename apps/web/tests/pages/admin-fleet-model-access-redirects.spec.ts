import { describe, expect, test, jest } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'

describe('US-006 legacy model access redirects', () => {
  test('AC-1: credentials page awaits the model access redirect', () => {
    const navigateTo = jest.fn(async () => undefined)
    mountSfc(webFile('pages', 'admin', 'fleet', 'credentials.vue'), { globals: { navigateTo } })
    expect(navigateTo).toHaveBeenCalledWith({ path: '/admin/fleet/model-access' }, { replace: true })
  })

  test('AC-2: provider keys page awaits the stored keys tab redirect', () => {
    const navigateTo = jest.fn(async () => undefined)
    mountSfc(webFile('pages', 'admin', 'fleet', 'provider-keys.vue'), { globals: { navigateTo } })
    expect(navigateTo).toHaveBeenCalledWith({ path: '/admin/fleet/model-access', query: { tab: 'keys' } }, { replace: true })
  })
})
