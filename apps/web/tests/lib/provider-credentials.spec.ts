import { describe, expect, test } from '@jest/globals'
import { isToolProvider } from '~/lib/provider-credentials'

describe('isToolProvider', () => {
  test('AC-1: recognizes MCP providers', () => {
    expect(isToolProvider('mcp-x')).toBe(true)
  })

  test('AC-2: recognizes web-search providers', () => {
    expect(isToolProvider('exa')).toBe(true)
  })

  test('AC-3: does not classify a model provider as a tool', () => {
    expect(isToolProvider('openai')).toBe(false)
  })
})
