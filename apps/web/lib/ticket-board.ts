/** The four lanes of the ticket board, and what a card and the "Needs you" filter say about a ticket. */

export type TicketStatus = 'CREATED' | 'VERIFIED' | 'IN_PROGRESS' | 'VERIFY_FIX' | 'CLOSED' | 'REJECTED'
export type BoardLane = 'todo' | 'progress' | 'check' | 'done'

/** In `include=work` lists only; absent on an older API. */
export interface TicketWork {
  kind: 'questions' | 'running' | 'waiting' | 'failed' | 'merge'
  step: string | null
  count: number | null
  at: string
  jobId: string | null
  flowId: string | null
}

export interface LaneTicket {
  status: TicketStatus
  updatedAt?: string
  work?: TicketWork | null
}

export const BOARD_LANES: readonly BoardLane[] = ['todo', 'progress', 'check', 'done']

/** Within a lane a confirmed report comes before a new one; the order of the list decides the rest. */
const LANE_STATUSES: Record<BoardLane, readonly TicketStatus[]> = {
  todo: ['VERIFIED', 'CREATED'],
  progress: ['IN_PROGRESS'],
  check: ['VERIFY_FIX'],
  done: ['CLOSED', 'REJECTED'],
}

const ASKS: ReadonlySet<TicketWork['kind']> = new Set(['questions', 'failed', 'merge'])

export const DONE_DAYS = 7
const DAY_MS = 86_400_000

export function laneOf(status: TicketStatus): BoardLane {
  return BOARD_LANES.find(lane => LANE_STATUSES[lane].includes(status)) ?? 'todo'
}

export function laneTickets<T extends LaneTicket>(tickets: readonly T[], lane: BoardLane): T[] {
  const statuses = LANE_STATUSES[lane]
  const rows = tickets.filter(ticket => statuses.includes(ticket.status))
  return lane === 'todo' ? statuses.flatMap(status => rows.filter(ticket => ticket.status === status)) : rows
}

/** A finished ticket takes no more work, so its last change is close to the day it was finished. */
export function isRecentlyDone(ticket: LaneTicket, now: Date): boolean {
  return ticket.updatedAt === undefined || now.getTime() - Date.parse(ticket.updatedAt) < DONE_DAYS * DAY_MS
}

/** A fix to check, a question to answer, a pull request to merge, or work that ended badly. */
export function needsYou(ticket: LaneTicket): boolean {
  if (ticket.status === 'VERIFY_FIX') return true
  if (ticket.status === 'CLOSED' || ticket.status === 'REJECTED') return false
  return ticket.work != null && ASKS.has(ticket.work.kind)
}

const STEPS: ReadonlySet<string> = new Set(['SPEC_REVIEW', 'PLAN', 'PRD_REVIEW', 'RUN', 'RULE', 'REVIEW', 'FIX'])

const WAITS: Readonly<Record<string, string>> = { WAITING_MERGE: 'tickets.work.waitingMerge', WAITING_TURN: 'tickets.work.waitingTurn' }

/** The line on a card: an i18n key under `tickets.work`, its values and its tone; null when there is nothing to say. */
export function workLine(work: TicketWork | null | undefined): { key: string; count?: number; tone: 'ask' | 'bad' | 'live' | 'calm' } | null {
  if (!work) return null
  switch (work.kind) {
    case 'questions': return { key: 'tickets.work.questions', count: work.count ?? 0, tone: 'ask' }
    case 'merge': return { key: 'tickets.work.merge', tone: 'ask' }
    case 'failed': return { key: 'tickets.work.failed', tone: 'bad' }
    case 'running': return { key: work.step !== null && STEPS.has(work.step) ? `tickets.work.step.${work.step}` : 'tickets.work.running', tone: 'live' }
    case 'waiting': return { key: WAITS[work.step ?? ''] ?? 'tickets.work.waitingApproval', tone: 'calm' }
    default: return null
  }
}

/** Where the work can be read or answered: the flow when there is one, else the job. */
export function workHref(slug: string, work: TicketWork | null | undefined): string | null {
  if (work?.flowId) return `/${slug}/flows/${work.flowId}`
  return work?.jobId ? `/${slug}/fleet/jobs/${work.jobId}` : null
}
