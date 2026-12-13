import { describe, expect, it } from '@jest/globals'
import { suggestedFeature, suggestedTitle } from '../../lib/thread-suggestions'

describe('conversation suggestions', () => {
  it('uses the first meaningful line and never splits Unicode characters', () => {
    expect(suggestedTitle('  \n  Audit\tlogs  \r\nmore')).toBe('Audit logs')
    expect(suggestedTitle('🚀'.repeat(100))).toBe('🚀'.repeat(90))
  })
  it('suggests a bounded branch name or an opaque fallback for sensitive and non-Latin input', () => {
    expect(suggestedFeature('Fix the login redirect!', '123')).toBe('fix-the-login-redirect')
    for (const text of ['修复登录', 'https://host/x', 'token: example', 'user@example.com', '']) {
      expect(suggestedFeature(text, '123')).toBe('thread-123')
    }
  })
})
