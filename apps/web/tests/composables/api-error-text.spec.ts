import { describe, expect, it } from '@jest/globals'
import { ApiError, apiErrorText } from '~/composables/useApi'

describe('apiErrorText', () => {
  const t = (key: string): string => `t:${key}`
  const fetchError = (over: object = {}): Error => Object.assign(new Error('[POST] "/api/x": <no response> Failed to fetch'), { name: 'FetchError', ...over })

  it('says that koda could not be reached when the request got no answer', () => {
    expect(apiErrorText(fetchError(), t)).toBe('t:common.networkError')
  })

  it('keeps what the API said', () => {
    expect(apiErrorText(new ApiError(1, 'Too many mocks', undefined, 409), t)).toBe('Too many mocks')
    expect(apiErrorText(fetchError({ status: 502, statusMessage: 'Bad Gateway' }), t)).toBe('Bad Gateway')
    expect(apiErrorText(new Error('other'), t)).toBe('other')
  })
})
