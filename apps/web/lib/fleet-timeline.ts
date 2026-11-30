import { summarizeEvent, visibleTimelineEvents, type TimelineEntry } from '~/lib/fleet-jobs'
import type { FleetJobEventDto } from '~/lib/fleet-types'

export interface TimelineGroup {
  id: string
  /** When the first event of the group happened. */
  createdAt: string
  /** When the last event of the group happened; equal to `createdAt` for a single row. */
  lastAt: string
  entry: TimelineEntry
  /** Consecutive bare status updates folded into this row; 1 for every other row. */
  count: number
}

/** A status update that carries no detail (no story, phase, progress, cost or finish result). */
const isBareSnapshot = (entry: TimelineEntry): boolean => entry.kind === 'snapshot' && entry.parts.length === 0

/**
 * R3-30: the timeline rows. Runner state events are dropped first (visibleTimelineEvents), then each run of
 * consecutive bare status updates folds into its first row with a count and the last time. Rows that carry what
 * changed never fold. Builds a new array; the input events are not mutated.
 */
export function groupTimelineEvents(events: readonly FleetJobEventDto[]): TimelineGroup[] {
  const groups: TimelineGroup[] = []
  for (const event of visibleTimelineEvents(events)) {
    const entry = summarizeEvent(event)
    const last = groups[groups.length - 1]
    if (last && isBareSnapshot(entry) && isBareSnapshot(last.entry)) {
      groups[groups.length - 1] = { ...last, count: last.count + 1, lastAt: event.createdAt }
    } else {
      groups.push({ id: event.id, createdAt: event.createdAt, lastAt: event.createdAt, entry, count: 1 })
    }
  }
  return groups
}
