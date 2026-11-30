import { describe, expect, test } from '@jest/globals'
import { attentionAdminHref, visibleStateReason } from '~/lib/fleet-dashboard'
import type { AttentionItem } from '~/lib/fleet-dashboard-types'

const runnerItem = (conditions: AttentionItem['conditions']): AttentionItem => ({
  key: 'runner_unhealthy:r1', kind: 'runner_unhealthy', severity: 'warning', subjectType: 'runner', subjectId: 'r1',
  subjectName: 'wk-mac', projectSlug: null, since: null, conditions,
})

describe('attentionAdminHref (R3-32)', () => {
  const ADMIN = '/admin/fleet'

  test('a project viewer who holds the admin dashboard gets a link for a configuration problem, to the admin page and never a runner page', () => {
    expect(attentionAdminHref(runnerItem([{ type: 'configuration' }]), 'project', ADMIN)).toBe(ADMIN)
  })

  test('no link without the admin href, on the admin scope, for a job, or for an item with no configuration condition', () => {
    expect(attentionAdminHref(runnerItem([{ type: 'configuration' }]), 'project', null)).toBeNull()
    expect(attentionAdminHref(runnerItem([{ type: 'configuration' }]), 'global', ADMIN)).toBeNull()
    expect(attentionAdminHref(runnerItem([{ type: 'offline', jobsHeld: 0 }]), 'project', ADMIN)).toBeNull()
    expect(attentionAdminHref({ ...runnerItem([{ type: 'configuration' }]), subjectType: 'job' }, 'project', ADMIN)).toBeNull()
  })
})

describe('visibleStateReason (R3-33)', () => {
  test('a reason that only repeats the state name is not shown under the chip', () => {
    expect(visibleStateReason('CANCELLED', 'cancelled')).toBeNull()
    expect(visibleStateReason('FAILED', 'Failed')).toBeNull()
    expect(visibleStateReason('CANCELLED', ' cancelled ')).toBeNull()
  })

  test('a real reason stays, and a missing one stays missing', () => {
    expect(visibleStateReason('CRASHED', 'readopt rejected: process gone')).toBe('readopt rejected: process gone')
    expect(visibleStateReason('COMPLETED', null)).toBeNull()
    expect(visibleStateReason('COMPLETED', '')).toBeNull()
  })
})
