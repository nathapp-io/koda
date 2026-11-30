import { describe, expect, test } from '@jest/globals'
import { muxChannelForUrl, upstreamPathForChannel } from '~/lib/live-mux-contract'

describe('muxChannelForUrl', () => {
  test("AC-1: maps the user events URL to 'me'", () => {
    expect(muxChannelForUrl('/api/me/events')).toBe('me')
  })

  test("AC-2: maps a project events URL to its project channel", () => {
    expect(muxChannelForUrl('/api/projects/web/events')).toBe('project:web')
  })

  test("AC-3: maps a project thread events URL to its thread channel", () => {
    expect(muxChannelForUrl('/api/projects/web/threads/th1/events')).toBe('thread:web:th1')
  })

  test("AC-4: maps a workspace thread events URL to its channel", () => {
    expect(muxChannelForUrl('/api/threads/t1/events')).toBe('workspace-thread:t1')
  })

  test('AC-5: rejects a project URL with a slug outside the slug rule', () => {
    expect(muxChannelForUrl('/api/projects/Bad_Slug/events')).toBeNull()
  })

  test('AC-6: rejects URLs that do not match a live channel shape', () => {
    expect(muxChannelForUrl('/api/projects/web/fleet/jobs')).toBeNull()
  })
})

describe('upstreamPathForChannel', () => {
  test("AC-7: maps the me channel to its API path", () => {
    expect(upstreamPathForChannel('me')).toBe('/me/events')
  })

  test('AC-8: maps a project channel to its API path', () => {
    expect(upstreamPathForChannel('project:web')).toBe('/projects/web/events')
  })

  test('AC-9: maps a project thread channel to its API path', () => {
    expect(upstreamPathForChannel('thread:web:th1')).toBe('/projects/web/threads/th1/events')
  })

  test('AC-10: maps a workspace thread channel to its API path', () => {
    expect(upstreamPathForChannel('workspace-thread:t1')).toBe('/threads/t1/events')
  })

  test('AC-11: rejects a project channel with a slug outside the slug rule', () => {
    expect(upstreamPathForChannel('project:Bad Slug')).toBeNull()
  })

  test('AC-12: rejects unknown channel kinds', () => {
    expect(upstreamPathForChannel('other:x')).toBeNull()
  })
})
