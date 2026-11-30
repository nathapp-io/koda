/**
 * R3-15 / R3-16: the ticket page's merged Activity feed and the PR hint under Next step.
 *
 * Pure functions over what the page already loads: the ticket's history
 * (`GET /projects/:slug/tickets/:ref/history`), its links (PR state kept current by the refresher)
 * and its comments.
 */

/** One row of `GET /projects/:slug/tickets/:ref/history` (the API's `TicketHistoryEntryDto`). */
export interface TicketHistoryEntry {
  id: string
  kind: 'created' | 'status' | 'assigned'
  fromStatus: string | null
  toStatus: string | null
  /** The new assignee's name; null when unassigned or when the assignee no longer resolves. */
  assigneeName: string | null
  /** True only when the event cleared the assignee. */
  unassigned: boolean
  actorName: string | null
  createdAt: string
}

/** The link fields the feed and the hint read. */
export interface FeedLink {
  id: string
  url: string
  createdAt: string
  prNumber?: number | null
  prState?: string | null
  prUpdatedAt?: string | null
}

export type FeedEvent =
  | { id: string; at: string; type: 'created'; actorName: string | null }
  | { id: string; at: string; type: 'status'; actorName: string | null; fromStatus: string | null; toStatus: string | null }
  | { id: string; at: string; type: 'assigned'; actorName: string | null; assigneeName: string | null; unassigned: boolean }
  | { id: string; at: string; type: 'prLinked' | 'prMerged' | 'prClosed'; prNumber: number | null }

export type FeedItem<C> = { kind: 'comment'; comment: C } | { kind: 'event'; event: FeedEvent }

const byTime = (a: { at: string }, b: { at: string }): number => Date.parse(a.at) - Date.parse(b.at)

function historyEvent(entry: TicketHistoryEntry): FeedEvent {
  const base = { id: entry.id, at: entry.createdAt, actorName: entry.actorName }
  if (entry.kind === 'status') return { ...base, type: 'status', fromStatus: entry.fromStatus, toStatus: entry.toStatus }
  if (entry.kind === 'assigned') return { ...base, type: 'assigned', assigneeName: entry.assigneeName, unassigned: entry.unassigned }
  return { ...base, type: 'created' }
}

/** A PR link is linked at its creation; a merged or closed one also ends at its last PR update. */
function linkEvents(link: FeedLink): FeedEvent[] {
  if (!link.prState) return []
  const prNumber = link.prNumber ?? null
  const linked: FeedEvent = { id: `${link.id}:linked`, at: link.createdAt, type: 'prLinked', prNumber }
  const endedAt = link.prUpdatedAt ?? null
  if (endedAt === null) return [linked]
  if (link.prState === 'merged') return [linked, { id: `${link.id}:merged`, at: endedAt, type: 'prMerged', prNumber }]
  if (link.prState === 'closed') return [linked, { id: `${link.id}:closed`, at: endedAt, type: 'prClosed', prNumber }]
  return [linked]
}

/** The ticket's own events, oldest first. */
export function ticketFeedEvents(history: readonly TicketHistoryEntry[], links: readonly FeedLink[]): FeedEvent[] {
  return [...history.map(historyEvent), ...links.flatMap(linkEvents)].sort(byTime)
}

/** Comments and events in one time line; on the same instant the comment comes first. */
export function mergeTicketFeed<C extends { id: string; createdAt: string }>(
  comments: readonly C[],
  events: readonly FeedEvent[],
): FeedItem<C>[] {
  const items = [
    ...comments.map((comment) => ({ at: comment.createdAt, rank: 0, item: { kind: 'comment', comment } as FeedItem<C> })),
    ...events.map((event) => ({ at: event.at, rank: 1, item: { kind: 'event', event } as FeedItem<C> })),
  ]
  return items.sort((a, b) => byTime(a, b) || a.rank - b.rank).map(({ item }) => item)
}

export type PrHint = { kind: 'mergedVerify' | 'merged' | 'closed'; prNumber: number | null }

/**
 * R3-15: what the linked PRs say about the next step, as a hint only (the status never changes by itself).
 * A merged PR wins; otherwise every PR closed means the work was closed without merging. An open or draft
 * PR, no PR at all, or a finished ticket gives no hint.
 */
export function prNextHint(status: string, links: readonly FeedLink[]): PrHint | null {
  if (status === 'CLOSED' || status === 'REJECTED') return null
  const prs = links.filter((link) => Boolean(link.prState))
  if (prs.length === 0) return null
  const merged = prs.filter((link) => link.prState === 'merged')
  if (merged.length > 0) {
    const latest = [...merged].sort((a, b) => Date.parse(b.prUpdatedAt ?? b.createdAt) - Date.parse(a.prUpdatedAt ?? a.createdAt))[0]
    // Submit Fix exists only from In progress; before the work starts a merged PR gives no hint.
    if (status === 'VERIFY_FIX') return { kind: 'mergedVerify', prNumber: latest?.prNumber ?? null }
    return status === 'IN_PROGRESS' ? { kind: 'merged', prNumber: latest?.prNumber ?? null } : null
  }
  if (prs.every((link) => link.prState === 'closed')) {
    return { kind: 'closed', prNumber: prs[prs.length - 1]?.prNumber ?? null }
  }
  return null
}
