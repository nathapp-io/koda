import type { ThreadMcpCatalogEntry } from './thread-types'

export interface ActiveThreadTrigger {
  kind: 'prompt' | 'resource'
  start: number
  query: string
}

export interface ThreadPromptRow {
  kind: 'prompt'
  insert: string
  label: string
  usage: string
  description: string | undefined
}

export interface ThreadResourceRow {
  kind: 'resource'
  insert: string
  label: string
  detail: string
}

export type ThreadMcpComposerRow = ThreadPromptRow | ThreadResourceRow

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

/** Flatten the advisory prompt snapshot into rows suitable for the composer. */
export function promptRows(catalog: Record<string, ThreadMcpCatalogEntry> | undefined): ThreadPromptRow[] {
  if (!catalog) return []
  return Object.entries(catalog).flatMap(([serverId, entry]) => entry.prompts.map((prompt) => {
    const label = `${serverId}:${prompt.name}`
    const usage = `/${label}${prompt.arguments.map((argument) => ` ${argument.required ? `<${argument.name}>` : `[${argument.name}]`}`).join('')}`
    return {
      kind: 'prompt' as const,
      insert: `/${label} `,
      label,
      usage,
      description: prompt.description,
    }
  }))
}

/** Flatten concrete resources; URIs with quotes cannot be safely represented by mention syntax. */
export function resourceRows(catalog: Record<string, ThreadMcpCatalogEntry> | undefined): ThreadResourceRow[] {
  if (!catalog) return []
  return Object.entries(catalog).flatMap(([serverId, entry]) => entry.resources.flatMap((resource) => {
    const detail = `${serverId}:${resource.uri}`
    if (resource.uri.includes('"')) return []
    const token = /\s/.test(detail) ? `@"${detail}"` : `@${detail}`
    return [{ kind: 'resource' as const, insert: `${token} `, label: resource.name, detail }]
  }))
}

/** Filter against all text visible in a row, without regard to case. */
export function filterRows<T extends ThreadMcpComposerRow>(rows: T[], query: string): T[] {
  const normalizedQuery = query.toLowerCase()
  if (!normalizedQuery) return rows
  return rows.filter((row) => Object.values(row).some((value) =>
    typeof value === 'string' && value.toLowerCase().includes(normalizedQuery),
  ))
}

/** Replace the complete active trigger word (and one following whitespace) with a completion. */
export function insertRow(
  draft: string,
  trigger: ActiveThreadTrigger,
  row: { insert: string },
): { draft: string; caret: number } {
  let end = trigger.start + 1
  while (end < draft.length && !/\s/.test(draft[end])) end += 1
  if (end < draft.length) end += 1
  const nextDraft = `${draft.slice(0, trigger.start)}${row.insert}${draft.slice(end)}`
  return { draft: nextDraft, caret: trigger.start + row.insert.length }
}

/** Whether any server's bounded catalog snapshot was truncated. */
export function catalogTruncated(catalog: Record<string, ThreadMcpCatalogEntry> | undefined): boolean {
  return Object.values(catalog ?? {}).some((entry) => entry.truncated === true)
}
