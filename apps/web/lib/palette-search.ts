/**
 * Matching for the command palette's query box.
 *
 * A command matches when every whitespace-separated word of the query appears in its searchable
 * text (its label plus hint), and a word ending in a plural `s` also matches the singular form.
 * The plural fallback keeps a renamed destination findable by the name people know it under: the
 * "Agent accounts" page still answers a query of "agents", which the old "Agents" label matched
 * as a plain substring before the rename.
 */
export function paletteMatches(searchText: string, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const text = searchText.toLowerCase()
  return words.every((word) => {
    if (text.includes(word)) return true
    if (word.length <= 2 || !word.endsWith('s')) return false
    // Match the singular as a whole word so "PRs" finds "PR" but not "Project".
    return text.split(/[^\p{L}\p{M}\p{N}_]+/u).includes(word.slice(0, -1))
  })
}
