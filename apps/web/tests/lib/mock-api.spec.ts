import { describe, expect, test } from '@jest/globals'
import { projectMockApi, workspaceMockApi } from '~/lib/mock-api'

/** The one place that knows where a mock lives: the project routes or the workspace thread routes. */

describe('projectMockApi', () => {
  const api = projectMockApi('acme', 'th1')
  const base = '/projects/acme/mocks/m1'

  test('builds every mock path under the project', () => {
    expect([
      api.mock('m1'), api.content('m1', 2), api.comments('m1'), api.comment('m1', 'c1'), api.send('m1'),
      api.manage('m1'), api.archive('m1'), api.restore('m1'), api.approval('m1'), api.targets('m1'),
    ]).toEqual([
      base, `${base}/versions/2/content`, `${base}/comments`, `${base}/comments/c1`, `${base}/comments/send`,
      base, `${base}/archive`, `${base}/restore`, `${base}/approval`, `${base}/targets`,
    ])
  })

  test('points at the project thread, its event stream and the mocks list', () => {
    expect(api.kind).toBe('project')
    expect(api.events).toBe('/api/projects/acme/threads/th1/events')
    expect(api.threadLink).toBe('/acme/threads/th1')
    expect(api.listLink).toBe('/acme/mocks')
    expect(api.threadList).toBe('/projects/acme/threads/th1/mocks')
    expect(api.viewer('m1', 2)).toBe('/acme/mocks/m1?v=2')
    expect(api.inboxSlug).toBe('acme')
    expect(api.notFoundLink).toBeNull()
    expect(api.sendApprovalKey).toBe('thread.message.send')
    expect(api.features).toEqual({ approval: true, targets: true, publishHint: true })
  })

  test('reads the thread id when it is asked, and has no thread path before there is one', () => {
    let threadId: string | null = null
    const lazy = projectMockApi('acme', () => threadId)
    expect([lazy.events, lazy.threadLink]).toEqual(['', ''])
    expect(lazy.threadList).toBe('')
    threadId = 'th9'
    expect([lazy.events, lazy.threadLink]).toEqual(['/api/projects/acme/threads/th9/events', '/acme/threads/th9'])
  })

  test('keeps an id in one path segment', () => {
    expect(api.comment('a/b', 'c?d')).toBe('/projects/acme/mocks/a%2Fb/comments/c%3Fd')
  })
})

describe('workspaceMockApi', () => {
  const api = workspaceMockApi('th1')
  const base = '/threads/th1/mocks/m1'

  test('builds every mock path under the thread', () => {
    expect([
      api.mock('m1'), api.content('m1', 2), api.comments('m1'), api.comment('m1', 'c1'), api.send('m1'),
      api.manage('m1'), api.archive('m1'), api.restore('m1'),
    ]).toEqual([
      base, `${base}/versions/2/content`, `${base}/comments`, `${base}/comments/c1`, `${base}/comments/send`,
      base, `${base}/archive`, `${base}/restore`,
    ])
  })

  test('has no approval, targets, publish hint or list, and names no project', () => {
    expect(api.kind).toBe('workspace')
    expect([api.approval('m1'), api.targets('m1'), api.listLink, api.inboxSlug]).toEqual([null, null, null, null])
    expect(api.features).toEqual({ approval: false, targets: false, publishHint: false })
    expect(api.events).toBe('/api/threads/th1/events')
    expect(api.threadLink).toBe('/threads/th1')
    expect(api.threadList).toBe('/threads/th1/mocks')
    expect(api.viewer('m/1', 2)).toBe('/threads/th1/mocks/m%2F1?v=2')
    expect(api.notFoundLink).toBe('/threads/th1')
    expect(api.sendApprovalKey).toBe('thread.workspace.message.send')
  })
})
