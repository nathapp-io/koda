import { describe, expect, it } from '@jest/globals'
import { suggestedFeature, suggestedTitle } from '../../lib/thread-suggestions'

describe('conversation suggestions', () => {
  it('uses the first meaningful line and never splits Unicode characters', () => {
    expect(suggestedTitle('  \n  Audit\tlogs  \r\nmore')).toBe('Audit logs')
    expect(suggestedTitle('🚀'.repeat(100))).toBe('🚀'.repeat(90))
  })
  it.each(['curl -H Authorization: Bearer demo-value', 'Update test environment PIN 1234',
    'Bearer demo-value', 'secret access code', 'https://host/x', 'user@example.com', 'X_KEY=abc',
    '验证码 1234', 'ghp_foobar'])('keeps sensitive input out of generated metadata (%s)', message => {
    expect(suggestedTitle(message, 'New conversation')).toBe('New conversation')
    expect(suggestedFeature(message, '123')).toBe('thread-123')
  })

  it('suggests a bounded branch name or an opaque fallback for sensitive and non-Latin input', () => {
    expect(suggestedFeature('Fix the login redirect!', '123')).toBe('fix-the-login-redirect')
    for (const text of ['修复登录', 'https://host/x', 'token: example', 'user@example.com', '']) {
      expect(suggestedFeature(text, '123')).toBe('thread-123')
    }
  })
})
