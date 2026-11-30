import { localDayBound } from '~/lib/local-day-range'

export interface TimelineQuery {
  eventTypes?: string
  from?: string
  to?: string
  cursor?: string
}

export function buildTimelineQuery(
  filters: TimelineQuery,
): Record<string, string> {
  const query: Record<string, string> = {}
  if (filters.eventTypes) query.eventTypes = filters.eventTypes
  if (filters.from) query.from = localDayBound(filters.from, false)
  if (filters.to) query.to = localDayBound(filters.to, true)
  if (filters.cursor) query.cursor = filters.cursor
  return query
}
