import { describe, expect, test } from '@jest/globals'
import { MODEL_ACCESS_PATH, MODEL_ACCESS_TABS, modelAccessTab } from '../../lib/model-access-tabs'

describe('model access tabs', () => {
  test('AC-1: opens the stored keys tab', () => {
    expect(modelAccessTab('keys')).toBe('keys')
  })

  test('AC-2: unknown tab defaults to access', () => {
    expect(modelAccessTab('bogus')).toBe('access')
  })

  test('AC-3: missing tab defaults to access', () => {
    expect(modelAccessTab(undefined)).toBe('access')
  })

  test('AC-4: first repeated query value wins', () => {
    expect(modelAccessTab(['profiles', 'keys'])).toBe('profiles')
  })

  test('AC-5: exports the model access route', () => {
    expect(MODEL_ACCESS_PATH).toBe('/admin/fleet/model-access')
    expect(MODEL_ACCESS_TABS).toEqual(['access', 'keys', 'profiles'])
  })
})
