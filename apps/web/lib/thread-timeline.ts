/**
 * Fleet S5a US-004: the thread timeline as one ordered list of messages and markers.
 *
 * Pure (no Vue imports). Only the latest write and the latest PLAN and RUN are known to the web
 * (C3-R1), so the timeline shows exactly those, anchored by their own timestamps.
 */

import type { FleetJobDto, FleetJobWorkflowOutcome } from '~/lib/fleet-types'
import { threadHandoffs } from '~/lib/thread-handoffs'
import type { ChatMessageDto, ThreadDetailDto, ThreadHandoffJob, ThreadWriteResult } from '~/lib/thread-types'

/** The loader's PLAN and RUN job details; a detail whose id is not the handoff's job is ignored. */
export interface HandoffJobs {
  plan: FleetJobDto | null
  run: FleetJobDto | null
  /** Latest handoff details across all repositories, keyed by job id. */
  byId?: Record<string, FleetJobDto | null>
}

export type ThreadTimelineEntry =
  | { kind: 'message'; key: string; message: ChatMessageDto; steered: boolean }
  | { kind: 'write'; key: string; write: ThreadWriteResult }
  | { kind: 'move'; key: 'move' }
  | { kind: 'job'; key: string; command: 'PLAN' | 'RUN'; handoff: ThreadHandoffJob; job: FleetJobDto | null }

/** What `ThreadWriteMarker` renders: a locale key, its params, and the (collapsible) path lists. */
export interface WriteMarkerView {
  key: string
  params: Record<string, string | number>
  paths: string[]
  ignored: string[]
}

/** A marker waits for the message it goes in front of; `anchor` is its timestamp, null when it has none. */
interface Marker {
  entry: ThreadTimelineEntry
  anchor: number | null
  /** write before PLAN before RUN, when two markers share a position and an anchor. */
  rank: number
}

const SHA_LENGTH = 7

function parseTime(iso: string): number | null {
  const time = Date.parse(iso)
  return Number.isNaN(time) ? null : time
}

/** The locale key and params for a write result; the path lists only exist on a publish. */
export function writeMarkerView(write: ThreadWriteResult): WriteMarkerView {
  switch (write.kind) {
    case 'published':
      return {
        key: 'fleet.threads.handoff.marker.published',
        params: { sha: write.sha.slice(0, SHA_LENGTH), count: write.paths.length },
        paths: write.paths,
        ignored: write.ignored,
      }
    case 'publish_failed':
      if (write.reason === 'branch_moved') {
        return { key: 'fleet.threads.handoff.marker.publishFailedBranchMoved', params: {}, paths: [], ignored: [] }
      }
      return { key: 'fleet.threads.handoff.marker.publishFailed', params: { reason: write.reason }, paths: [], ignored: [] }
    case 'discarded':
      return {
        key: 'fleet.threads.handoff.marker.discarded',
        params: { sha: write.sha.slice(0, SHA_LENGTH) },
        paths: [],
        ignored: [],
      }
    case 'discard_failed':
      return { key: 'fleet.threads.handoff.marker.discardFailed', params: { reason: write.reason }, paths: [], ignored: [] }
  }
}

/** The outcome locale key under `fleet.jobs.workflow.outcome`: the wire `local-only` is `localOnly`. */
export function workflowOutcomeKey(outcome: FleetJobWorkflowOutcome): 'ready' | 'draft' | 'localOnly' {
  return outcome === 'local-only' ? 'localOnly' : outcome
}

/**
 * The PR link is runner-written text, so only an absolute http(s) URL becomes a link; anything else
 * (a script scheme, a relative path) is not linked.
 */
export function safePrHref(url: string | null): string | null {
  if (url === null) return null
  return /^https?:\/\//i.test(url) ? url : null
}

/** Where a marker goes: in front of the first message created strictly later than its anchor. */
function markerPosition(messages: readonly ChatMessageDto[], anchor: number | null): number {
  if (anchor === null) return messages.length
  const index = messages.findIndex(message => {
    const created = parseTime(message.createdAt)
    return created !== null && created > anchor
  })
  return index === -1 ? messages.length : index
}

function compareMarkers(a: { position: number; marker: Marker }, b: { position: number; marker: Marker }): number {
  if (a.position !== b.position) return a.position - b.position
  const [anchorA, anchorB] = [a.marker.anchor, b.marker.anchor]
  if (anchorA !== anchorB) {
    if (anchorA === null) return 1
    if (anchorB === null) return -1
    return anchorA - anchorB
  }
  return a.marker.rank - b.marker.rank
}

function jobMarker(handoff: ThreadHandoffJob | null, command: 'PLAN' | 'RUN', detail: FleetJobDto | null): Marker | null {
  if (handoff === null) return null
  const job = detail !== null && detail.id === handoff.jobId ? detail : null
  return {
    entry: { kind: 'job', key: `job:${handoff.jobId}`, command, handoff, job },
    anchor: job === null ? null : parseTime(job.queuedAt),
    rank: command === 'PLAN' ? 1 : 2,
  }
}

/**
 * The transcript: messages in seq order, with steered messages moved immediately before the latest
 * assistant message of their turn. The latest write of each worktree and the PLAN/RUN stay placed by
 * timestamp; a move marker follows its seq anchor.
 *
 * thread-grow-in-place US-015: a thread's last Publish or Discard belongs to a worktree, so a thread with two worktrees
 * shows one write marker per worktree that has one.
 */
export function buildThreadTimeline(
  messages: readonly ChatMessageDto[],
  thread: ThreadDetailDto,
  jobs: HandoffJobs,
): ThreadTimelineEntry[] {
  const markers: Marker[] = []
  for (const worktree of thread.worktrees ?? []) {
    const lastWrite = worktree.lastWrite
    if (lastWrite === null) continue
    markers.push({
      // branch fix B7: two worktrees of one thread can publish on the same turn, so they share `lastWrite.jobId`;
      // the worktree's repository keeps their marker keys distinct and Vue from reusing one row for the other.
      entry: { kind: 'write', key: `write:${worktree.repoId}:${lastWrite.jobId}`, write: lastWrite },
      anchor: parseTime(lastWrite.at),
      rank: 0,
    })
  }
  for (const { handoff } of threadHandoffs(thread)) {
    for (const [slot, command] of [['plan', 'PLAN'], ['run', 'RUN']] as const) {
      const entry = handoff[slot]
      if (entry === null) continue
      const detail = jobs.byId?.[entry.jobId] ?? jobs[slot]
      const marker = jobMarker(entry, command, detail)
      if (marker !== null) {
        markers.push(marker)
      }
    }
  }

  const orderedMessages = [...messages].sort((a, b) => a.seq - b.seq)
  const assistantByTurn = new Map<string, ChatMessageDto>()
  for (const message of orderedMessages) {
    if (message.role === 'assistant' && message.turnId !== null) assistantByTurn.set(message.turnId, message)
  }
  const steeredByTurn = new Map<string, ChatMessageDto[]>()
  for (const message of orderedMessages) {
    if (message.status !== 'steered' || message.turnId === null || !assistantByTurn.has(message.turnId)) continue
    const matches = steeredByTurn.get(message.turnId) ?? []
    matches.push(message)
    steeredByTurn.set(message.turnId, matches)
  }
  const placedSteered = new Set([...steeredByTurn.values()].flat())
  const transcriptMessages: Array<{ message: ChatMessageDto; steered: boolean }> = []
  for (const message of orderedMessages) {
    if (placedSteered.has(message)) continue
    if (message.role === 'assistant' && message.turnId !== null && assistantByTurn.get(message.turnId)?.id === message.id) {
      for (const steered of steeredByTurn.get(message.turnId) ?? []) transcriptMessages.push({ message: steered, steered: true })
    }
    transcriptMessages.push({ message, steered: false })
  }

  const placed = markers
    .map(marker => ({ position: markerPosition(transcriptMessages.map(item => item.message), marker.anchor), marker }))
    .sort(compareMarkers)

  const timeline: ThreadTimelineEntry[] = []
  let next = 0
  transcriptMessages.forEach(({ message, steered }, index) => {
    while (next < placed.length && placed[next].position <= index) {
      timeline.push(placed[next].marker.entry)
      next += 1
    }
    timeline.push({ kind: 'message', key: message.id, message, steered })
    if (thread.movedAt && thread.movedAfterSeq === message.seq) timeline.push({ kind: 'move', key: 'move' })
  })
  while (next < placed.length) {
    timeline.push(placed[next].marker.entry)
    next += 1
  }
  if (thread.movedAt && !timeline.some(entry => entry.kind === 'move')) timeline.push({ kind: 'move', key: 'move' })
  return timeline
}
