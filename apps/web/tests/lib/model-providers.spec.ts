import { describe, expect, test } from '@jest/globals'
import { modelProvidersPath } from '~/lib/model-providers'

describe('modelProvidersPath', () => {
  test('AC-9: encodes the project slug as a path segment', () => {
    expect(modelProvidersPath('a b')).toBe('/projects/a%20b/fleet/model-providers')
  })
})
