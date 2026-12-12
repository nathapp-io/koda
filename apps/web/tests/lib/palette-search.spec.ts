import { describe, expect, test } from '@jest/globals'
import { paletteMatches } from '../../lib/palette-search'

// The palette builds this text from a command's label plus its scope hint.
const agents = (slug = 'acme') => `Agent accounts ${slug}`

describe('paletteMatches', () => {
  test('AC-1: an empty query matches everything', () => {
    expect(paletteMatches('Board', '')).toBe(true)
    expect(paletteMatches('Board', '   ')).toBe(true)
  })

  test('AC-2: a plain substring of the label matches, case-insensitively', () => {
    expect(paletteMatches(agents(), 'account')).toBe(true)
    expect(paletteMatches(agents(), 'AGENT')).toBe(true)
  })

  test('AC-3: the plural of a label word matches the singular it spells', () => {
    // The page was "Agents" before the agent-accounts rename; the query people type did not change.
    expect(paletteMatches(agents(), 'agents')).toBe(true)
    expect(paletteMatches('Project tickets', 'projects')).toBe(true)
    expect(paletteMatches('Project tickets', 'tickets')).toBe(true)
  })

  test('only the plural fallback requires a whole word', () => {
    expect(paletteMatches('Acme Project', 'PRs')).toBe(false)
    expect(paletteMatches('Subagent', 'agents')).toBe(false)
    expect(paletteMatches('Acme Project', 'pr')).toBe(true)
    expect(paletteMatches('Review (PR)', 'PRs')).toBe(true)
    expect(paletteMatches('Agent accounts', 'agents')).toBe(true)
  })

  test('AC-4: every word of the query must match', () => {
    expect(paletteMatches(agents(), 'agent accounts')).toBe(true)
    expect(paletteMatches(agents(), 'agents acme')).toBe(true)
    expect(paletteMatches(agents(), 'agents zebra')).toBe(false)
  })

  test('AC-5: a short word is not shortened, so "as" never means "a"', () => {
    expect(paletteMatches('Agent accounts', 'as')).toBe(false)
  })

  test('AC-6: a query that matches nothing is rejected', () => {
    expect(paletteMatches(agents(), 'labels')).toBe(false)
  })
})
