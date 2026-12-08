import { describe, expect, test } from '@jest/globals'
import { activeTrigger, catalogTruncated, filterRows, insertRow, promptRows, resourceRows } from '~/lib/thread-mcp-composer'
import type { ThreadMcpCatalogEntry } from '~/lib/thread-types'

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

describe('MCP composer rows', () => {
  const catalog: Record<string, ThreadMcpCatalogEntry> = {
    docs: {
      at: '2027-01-01T00:00:00.000Z',
      resources: [{ uri: 'docs://guide/intro', name: 'Intro' }],
      prompts: [{ name: 'review', arguments: [
        { name: 'path', required: true },
        { name: 'focus', required: false },
      ] }],
    },
  }

  test('AC-1: builds prompt rows with required and optional argument usage', () => {
    expect(promptRows(catalog)).toEqual([{
      kind: 'prompt', insert: '/docs:review ', label: 'docs:review',
      usage: '/docs:review <path> [focus]', description: undefined,
    }])
  })

  test('AC-2: builds resource rows with their server-qualified URI', () => {
    expect(resourceRows(catalog)).toEqual([{
      kind: 'resource', insert: '@docs:docs://guide/intro ', label: 'Intro', detail: 'docs:docs://guide/intro',
    }])
  })

  test('AC-3: quotes resource inserts containing whitespace', () => {
    const spaced = { docs: { ...catalog.docs, resources: [{ uri: 'docs://my guide', name: 'Guide' }] } }
    expect(resourceRows(spaced)[0]?.insert).toBe('@"docs:docs://my guide" ')
  })

  test('AC-4: excludes resource URIs containing a double quote', () => {
    const quoted = { docs: { ...catalog.docs, resources: [{ uri: 'docs://my"guide', name: 'Guide' }] } }
    expect(resourceRows(quoted)).toEqual([])
  })

  test('AC-5: filters displayed row text without case sensitivity', () => {
    const rows = [...promptRows(catalog), {
      kind: 'prompt' as const, insert: '/docs:intro ', label: 'docs:intro', usage: '/docs:intro', description: undefined,
    }]
    expect(filterRows(rows, 'REV')).toEqual([rows[0]])
  })

  test('AC-6: replaces the trigger word and preserves following text', () => {
    expect(insertRow('see @do now', { kind: 'resource', start: 4, query: 'do' }, { insert: '@docs:x ' }))
      .toEqual({ draft: 'see @docs:x now', caret: 12 })
  })

  test('AC-7: inserts prompt at draft end and returns caret', () => {
    expect(insertRow('/re', { kind: 'prompt', start: 0, query: 're' }, { insert: '/docs:review ' }))
      .toEqual({ draft: '/docs:review ', caret: 13 })
  })

  test('AC-8: detects a truncated catalog entry', () => {
    expect(catalogTruncated({ docs: { ...catalog.docs, truncated: true } })).toBe(true)
  })

  test('AC-9: reports a complete catalog as not truncated', () => {
    expect(catalogTruncated(catalog)).toBe(false)
  })

  test('AC-10: has no prompt rows without a catalog', () => {
    expect(promptRows(undefined)).toEqual([])
  })

  test('AC-11: has no resource rows without a catalog', () => {
    expect(resourceRows(undefined)).toEqual([])
  })
})
