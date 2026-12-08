import { describe, expect, test } from '@jest/globals'
import { activeTrigger } from '~/lib/thread-mcp-composer'

describe('activeTrigger', () => {
  test('AC-1: detects a prompt trigger at the end of its word', () => {
    expect(activeTrigger('/do', 3)).toEqual({ kind: 'prompt', start: 0, query: 'do' })
  })

  test('AC-2: rejects a slash trigger outside the draft start', () => {
    expect(activeTrigger('hello /do', 9)).toBeNull()
  })

  test('AC-3: detects a resource trigger after whitespace', () => {
    expect(activeTrigger('see @do', 7)).toEqual({ kind: 'resource', start: 4, query: 'do' })
  })

  test('AC-4: detects a resource trigger at draft start', () => {
    expect(activeTrigger('@do', 3)).toEqual({ kind: 'resource', start: 0, query: 'do' })
  })

  test('AC-5: rejects an at-sign embedded in a word', () => {
    expect(activeTrigger('a@b', 3)).toBeNull()
  })

  test('AC-6: rejects a caret after the first slash word', () => {
    expect(activeTrigger('/docs:review x', 14)).toBeNull()
  })

  test('AC-7: rejects a caret outside the resource word', () => {
    expect(activeTrigger('see @do', 3)).toBeNull()
  })
})
