import { describe, expect, test } from '@jest/globals'
import { projectNavGroup, projectNavParent } from '../../lib/nav-groups'

describe('project navigation', () => {
  test.each([
    ['labels', 'tools'], ['agents', 'tools'], ['mocks', 'tools'], ['mocks/m1', 'tools'], ['approvals', 'tools'], ['approval-policies', 'tools'],
    ['kb', 'knowledge'], ['timeline', 'knowledge'], ['memory', 'knowledge'], ['code-intel', 'knowledge'],
    ['flows/123', 'fleet'], ['fleet/overview', 'fleet'], ['fleet/analytics', 'fleet'],
    ['fleet/budgets', 'fleet'], ['fleet/schedules/123', 'fleet'],
  ])('opens the correct disclosure for %s', (path, expected) => {
    expect(projectNavGroup('/web/' + path)).toBe(expected)
  })

  test.each(['', 'search', 'threads/new', 'repos', 'fleet', 'fleet/dispatch', 'fleet/jobs/run/logs', 'fleet/repos/id/config', 'settings'])(
    'primary destination %s needs no disclosure', path => {
      expect(projectNavGroup('/web/' + path)).toBeNull()
    },
  )

  test.each([
    ['tickets/APP-3', 'board'], ['threads/abc', 'threads'], ['flows/abc', 'flows'],
    ['mocks/m1', 'mocks'], ['mocks', 'mocks'], ['fleet/jobs/abc/logs', 'runs'], ['fleet/repos/id/config', 'repos'], ['fleet/schedules/id', 'schedules'],
  ])('highlights the parent of %s', (path, expected) => {
    expect(projectNavParent('/web/' + path)).toBe(expected)
  })
})
