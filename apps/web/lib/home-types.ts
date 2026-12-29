/**
 * Shapes of `GET /home` (apps/api/src/home) — the cross-project dashboard snapshot.
 * Kept mirroring the API DTOs; the API owns the aggregation, the web only renders it.
 */

export interface HomeTicket {
  id: string
  projectId: string
  projectSlug: string
  ref: string
  title: string
  type: string
  status: string
  priority: string
  updatedAt: string
}

export interface HomeApproval {
  id: string
  /** The engine's permission key; the row's label when it carries no fleet type. */
  permissionKey: string
  /** The fleet approval type, or `null` for an ask that is not a fleet one. */
  type: string | null
  projectId: string | null
  projectSlug: string | null
  jobId: string | null
  requestedAt: string
  expiresAt: string | null
}

export interface HomeJob {
  id: string
  projectId: string
  projectSlug: string
  feature: string
  threadTitle: string | null
  command: string
  state: string
  stateReason: string | null
  pendingApprovals: number
  costSpentUsd: string
  resultPrUrl: string | null
  queuedAt: string
  finishedAt: string | null
  reason: 'failed' | 'blocked'
  canDismiss: boolean
}

export interface HomeProject {
  id: string
  name: string
  key: string
  slug: string
  description: string | null
  openTickets: number
  attentionJobs: number
}

export interface HomeActivity {
  id: string
  eventType: 'ticket_event' | 'agent_event' | 'decision_event'
  projectSlug: string
  action: string
  actorId: string
  actorName: string | null
  ticketId: string | null
  ticketRef: string | null
  ticketTitle: string | null
  ticketDeleted: boolean
  createdAt: string
}

export interface HomeMission {
  id: string
  projectSlug: string
  name: string
  state: string
  reason: string | null
  detail: string | null
  openItems: number
}

export interface HomeNeedsYou {
  tickets: HomeTicket[]
  ticketsTotal: number
  approvals: HomeApproval[]
  approvalsTotal: number
  jobs: HomeJob[]
  jobsTotal: number
  /** Optional for compatibility with an older home API. */
  missions?: HomeMission[]
  /** Optional for compatibility with an older home API. */
  missionsTotal?: number
}

export interface HomeSnapshot {
  generatedAt: string
  needsYou: HomeNeedsYou
  projects: HomeProject[]
  activity: HomeActivity[]
}
