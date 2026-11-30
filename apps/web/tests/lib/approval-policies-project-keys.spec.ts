import { describe, expect, test } from '@jest/globals'
import { keysApplicableToProject } from '../../lib/approval-policies'
import type { ApprovableKey } from '../../lib/approval-policies'

// R3-39: a project page lists only the keys its scope can apply to; a global-only key is left out.
const key = (over: Partial<ApprovableKey>): ApprovableKey => ({ key: 'ticket.read', scope: 'project', risk: 'low', floor: 'none', default: 'none', ...over } as ApprovableKey)

describe('keysApplicableToProject (R3-39)', () => {
  test('drops global-scope keys and keeps project and any-scope keys, in their order', () => {
    const keys = [
      key({ key: 'agent.capabilities.update', scope: 'global' }),
      key({ key: 'ticket.read', scope: 'project' }),
      key({ key: 'fleet.job.read', scope: 'any' }),
      key({ key: 'user.read', scope: 'global' }),
    ]
    expect(keysApplicableToProject(keys).map(entry => entry.key)).toEqual(['ticket.read', 'fleet.job.read'])
  })

  test('returns an empty list for an empty input and never mutates the input', () => {
    const keys = [key({ key: 'user.read', scope: 'global' })]
    expect(keysApplicableToProject([])).toEqual([])
    expect(keysApplicableToProject(keys)).toEqual([])
    expect(keys).toHaveLength(1)
  })
})
