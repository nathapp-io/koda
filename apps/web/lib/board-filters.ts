/** R3-14: the board's client-side filters over the loaded tickets (search, priority, assignee, type, label). */

export interface BoardTicket {
  id: string
  ref: string
  title: string
  type: string
  priority: string
  assignee?: { kind: string; id: string; name: string } | null
  labels?: ReadonlyArray<{ id: string; name: string }>
}

export interface BoardFilters {
  search?: string
  priority?: string | null
  /** An assignee id, or `none` for tickets with no assignee. */
  assigneeId?: string | null
  type?: string | null
  labelId?: string | null
}

/** The `assigneeId` value that selects unassigned tickets. */
export const UNASSIGNED = 'none'

export function filterBoardTickets<T extends BoardTicket>(tickets: readonly T[], filters: BoardFilters): T[] {
  const query = (filters.search ?? '').trim().toLowerCase()
  return tickets.filter((ticket) =>
    (!filters.priority || ticket.priority === filters.priority)
    && (!filters.type || ticket.type === filters.type)
    && (!filters.assigneeId
      || (filters.assigneeId === UNASSIGNED ? !ticket.assignee : ticket.assignee?.id === filters.assigneeId))
    && (!filters.labelId || (ticket.labels ?? []).some((label) => label.id === filters.labelId))
    && (!query || `${ticket.ref} ${ticket.title}`.toLowerCase().includes(query)))
}

export interface BoardFilterOptions {
  assignees: Array<{ id: string; name: string }>
  types: string[]
  labels: Array<{ id: string; name: string }>
}

/** The choices present on the loaded board, each once, assignees and labels sorted by name. */
export function boardFilterOptions(tickets: readonly BoardTicket[]): BoardFilterOptions {
  const assignees = new Map<string, string>()
  const labels = new Map<string, string>()
  const types = new Set<string>()
  for (const ticket of tickets) {
    if (ticket.assignee) assignees.set(ticket.assignee.id, ticket.assignee.name)
    for (const label of ticket.labels ?? []) labels.set(label.id, label.name)
    types.add(ticket.type)
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)
  return {
    assignees: [...assignees].map(([id, name]) => ({ id, name })).sort(byName),
    types: [...types].sort(),
    labels: [...labels].map(([id, name]) => ({ id, name })).sort(byName),
  }
}

export interface BoardFilterSelection {
  assigneeId: string
  labelId: string
  type: string
}

/**
 * The selection with any assignee, label or type no longer on the board reset to "any" (`''`), so a live
 * reload that removes the last matching ticket cannot leave a hidden filter matching nothing.
 */
export function activeBoardFilters(selection: BoardFilterSelection, options: BoardFilterOptions): BoardFilterSelection {
  const assigneeOk = selection.assigneeId === '' || selection.assigneeId === UNASSIGNED
    || options.assignees.some((person) => person.id === selection.assigneeId)
  const labelOk = selection.labelId === '' || options.labels.some((label) => label.id === selection.labelId)
  const typeOk = selection.type === '' || options.types.includes(selection.type)
  return {
    assigneeId: assigneeOk ? selection.assigneeId : '',
    labelId: labelOk ? selection.labelId : '',
    type: typeOk ? selection.type : '',
  }
}
