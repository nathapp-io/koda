export interface ActiveThreadTrigger {
  kind: 'prompt' | 'resource'
  start: number
  query: string
}

/** Find a supported composer trigger whose word contains the caret position. */
export function activeTrigger(draft: string, caret: number): ActiveThreadTrigger | null {
  if (!Number.isInteger(caret) || caret < 0 || caret > draft.length) return null

  if (draft.startsWith('/')) {
    const end = draft.search(/\s/)
    const wordEnd = end === -1 ? draft.length : end
    if (caret >= 1 && caret <= wordEnd) {
      return { kind: 'prompt', start: 0, query: draft.slice(1, caret) }
    }
  }

  const atPattern = /(^|\s)@/g
  for (const match of draft.matchAll(atPattern)) {
    const start = match.index + match[1].length
    let wordEnd = start + 1
    while (wordEnd < draft.length && !/\s/.test(draft[wordEnd])) wordEnd += 1
    if (caret >= start + 1 && caret <= wordEnd) {
      return { kind: 'resource', start, query: draft.slice(start + 1, caret) }
    }
  }

  return null
}
