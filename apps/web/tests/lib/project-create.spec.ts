import { createProjectSchema, deriveProjectKey, deriveProjectSlug, KEY_INITIALS_MAX, KEY_MIN } from '~/lib/project-create'

const t = (key: string) => key

describe('deriveProjectSlug', () => {
  it('AC-1: replaces runs of unsupported characters with one hyphen', () => {
    expect(deriveProjectSlug('My  Awesome Project!')).toBe('my-awesome-project')
  })

  it('AC-2: trims leading and trailing hyphens', () => {
    expect(deriveProjectSlug('--Pulse--')).toBe('pulse')
  })

  it('AC-3: returns empty for names without ASCII slug characters', () => {
    expect(deriveProjectSlug('测试')).toBe('')
  })
})

describe('deriveProjectKey', () => {
  it('AC-4: derives initials from multiple words', () => {
    expect(deriveProjectKey('Audit Probe')).toBe('AP')
  })

  it('AC-5: derives a prefix from one word', () => {
    expect(deriveProjectKey('pulse')).toBe('PULS')
  })

  it('AC-6: treats digits as word separators and drops them', () => {
    expect(deriveProjectKey('nax-agent v2')).toBe('NAV')
  })

  it('AC-7: limits multi-word initials to KEY_INITIALS_MAX', () => {
    expect(KEY_INITIALS_MAX).toBe(6)
    expect(deriveProjectKey('a b c d e f g h')).toBe('ABCDEF')
  })

  it('AC-8: returns empty when the derived key is shorter than KEY_MIN', () => {
    expect(KEY_MIN).toBe(2)
    expect(deriveProjectKey('x')).toBe('')
  })
})

describe('createProjectSchema', () => {
  it('AC-9: trims the name then reports the localized minimum-length message', () => {
    const result = createProjectSchema(t).safeParse({ name: ' A ', slug: 'a', key: 'AB' })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.find(issue => issue.path[0] === 'name')?.message).toBe('projects.validation.nameMin')
  })

  it('AC-10: rejects a slug with repeated hyphens using the slug format message', () => {
    const result = createProjectSchema(t).safeParse({ name: 'Alpha', slug: 'a--b', key: 'AB' })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.find(issue => issue.path[0] === 'slug')?.message).toBe('projects.validation.slugFormat')
  })

  it('AC-11: rejects a one-letter key using the minimum message', () => {
    const result = createProjectSchema(t).safeParse({ name: 'Alpha', slug: 'alpha', key: 'A' })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.find(issue => issue.path[0] === 'key')?.message).toBe('projects.validation.keyMin')
  })

  it('AC-12: rejects a seven-letter key using the maximum message', () => {
    const result = createProjectSchema(t).safeParse({ name: 'Alpha', slug: 'alpha', key: 'ABCDEFG' })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.find(issue => issue.path[0] === 'key')?.message).toBe('projects.validation.keyMax')
  })

  it('AC-13: rejects non-letter keys using the format message', () => {
    const result = createProjectSchema(t).safeParse({ name: 'Alpha', slug: 'alpha', key: 'AB1' })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.find(issue => issue.path[0] === 'key')?.message).toBe('projects.validation.keyFormat')
  })

  it('AC-14: accepts a valid project without a description', () => {
    expect(createProjectSchema(t).safeParse({ name: 'Pulse', slug: 'pulse', key: 'PULS' })).toEqual({
      success: true,
      data: { name: 'Pulse', slug: 'pulse', key: 'PULS' },
    })
  })
})
