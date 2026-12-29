import type { PrincipalRef } from '../permissions/permissions.types';
import type { DecideScopes } from '../permissions/permission.service';

/**
 * Home dashboard (UX redesign slice 2): one cross-project snapshot for the signed-in user.
 * The API does the aggregation so the web dashboard stays one request (MASTER-PLAN §6 slice 2).
 */

/** Per-section caps; totals are exact regardless of the caps. */
export const HOME_LIMITS = {
  tickets: 8,
  approvals: 8,
  jobs: 8,
  missions: 8,
  activity: 10,
  /** Pending approvals read for the blocked-jobs lookup; the display list is capped at `approvals`. */
  pendingScan: 200,
  activityScan: 25,
} as const;

/** Failed/escalated/crashed older than this is history, not "needs you". */
export const ATTENTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const OPEN_TICKET_STATUSES = ['CREATED', 'VERIFIED', 'IN_PROGRESS', 'VERIFY_FIX'] as const;

export const FAILED_JOB_STATES = ['FAILED', 'ESCALATED', 'CRASHED'] as const;
export const ACTIVE_JOB_STATES = ['QUEUED', 'ASSIGNED'] as const;

export interface HomeCaller {
  id: string;
  globalAdmin: boolean;
}

/** Engine visibility scope for pending approval requests. */
export interface HomeApprovalScope {
  visibility: { principal: PrincipalRef; scopes: DecideScopes };
}

export interface HomeProjectRow {
  id: string;
  name: string;
  key: string;
  slug: string;
  description: string | null;
}

export interface HomeTicketRow {
  id: string;
  projectId: string;
  number: number;
  type: string;
  title: string;
  status: string;
  priority: string;
  updatedAt: Date;
  project: { key: string; slug: string };
}

export interface HomeApprovalRow {
  id: string;
  permissionKey: string;
  type: string | null;
  projectId: string | null;
  jobId: string | null;
  requestedAt: Date;
  expiresAt: Date | null;
}

export interface HomeJobRow {
  id: string;
  projectId: string;
  feature: string;
  command: string;
  state: string;
  stateReason: string | null;
  threadTitle: string | null;
  costSpentUsd: string;
  resultPrUrl: string | null;
  queuedAt: Date;
  finishedAt: Date | null;
  project: { slug: string };
}

export interface HomeMissionRow {
  id: string;
  projectId: string;
  name: string;
  state: 'RUNNING' | 'PAUSED';
  stopReason: string | null;
  stopDetail: string | null;
  openItems: number;
  createdAt: Date;
  project: { slug: string };
}

export interface HomeActivityRow {
  id: string;
  projectId: string;
  eventType: 'ticket_event' | 'agent_event' | 'decision_event';
  action: string;
  actorId: string;
  ticketId: string | null;
  actorName: string | null;
  ticketRef: string | null;
  ticketTitle: string | null;
  ticketDeleted: boolean;
  createdAt: Date;
}

export interface HomeTicketView {
  id: string;
  projectId: string;
  projectSlug: string;
  ref: string;
  title: string;
  type: string;
  status: string;
  priority: string;
  updatedAt: Date;
}

export interface HomeApprovalView {
  id: string;
  permissionKey: string;
  type: string | null;
  projectId: string | null;
  projectSlug: string | null;
  jobId: string | null;
  requestedAt: Date;
  expiresAt: Date | null;
}

export interface HomeJobView {
  id: string;
  projectId: string;
  projectSlug: string;
  feature: string;
  command: string;
  state: string;
  stateReason: string | null;
  threadTitle: string | null;
  pendingApprovals: number;
  costSpentUsd: string;
  resultPrUrl: string | null;
  queuedAt: Date;
  finishedAt: Date | null;
  /** Why the job needs you: a pending decision blocks it, or it finished failed. */
  reason: 'failed' | 'blocked';
  canDismiss: boolean;
}

export interface HomeProjectView extends HomeProjectRow {
  openTickets: number;
  attentionJobs: number;
}

export interface HomeMissionView {
  id: string;
  projectId: string;
  projectSlug: string;
  name: string;
  state: 'RUNNING' | 'PAUSED';
  /** Why koda paused it; both null for a mission that only has open items. */
  reason: string | null;
  detail: string | null;
  openItems: number;
}

export interface HomeActivityView {
  id: string;
  eventType: HomeActivityRow['eventType'];
  projectSlug: string;
  action: string;
  actorId: string;
  ticketId: string | null;
  actorName: string | null;
  ticketRef: string | null;
  ticketTitle: string | null;
  ticketDeleted: boolean;
  createdAt: Date;
}

export interface HomeView {
  generatedAt: Date;
  needsYou: {
    tickets: HomeTicketView[];
    ticketsTotal: number;
    approvals: HomeApprovalView[];
    approvalsTotal: number;
    jobs: HomeJobView[];
    jobsTotal: number;
    missions: HomeMissionView[];
    missionsTotal: number;
  };
  projects: HomeProjectView[];
  activity: HomeActivityView[];
}

const NEWEST_FIRST = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number =>
  b.createdAt.getTime() - a.createdAt.getTime() || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);

const byQueuedDesc = (a: HomeJobRow, b: HomeJobRow): number =>
  b.queuedAt.getTime() - a.queuedAt.getTime() || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);

const byFinishedDesc = (a: HomeJobRow, b: HomeJobRow): number =>
  (b.finishedAt?.getTime() ?? 0) - (a.finishedAt?.getTime() ?? 0) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);

export interface HomeSnapshotInput {
  now: Date;
  projects: HomeProjectRow[];
  tickets: HomeTicketRow[];
  ticketsTotal: number;
  approvals: HomeApprovalRow[];
  approvalsTotal: number;
  failedJobs: HomeJobRow[];
  failedJobsTotal: number;
  blockedJobs: HomeJobRow[];
  blockedJobsTotal: number;
  missions: HomeMissionRow[];
  missionsTotal: number;
  openTicketsByProject: Map<string, number>;
  attentionJobsByProject: Map<string, number>;
  activity: {
    ticketEvents: HomeActivityRow[];
    agentEvents: HomeActivityRow[];
    decisionEvents: HomeActivityRow[];
  };
  limits?: Partial<typeof HOME_LIMITS>;
  dismissableProjectIds?: ReadonlySet<string>;
}

/** Pure assembly: capping, ordering and the attention-first project sort. Kept side-effect free for tests. */
export function buildHomeView(input: HomeSnapshotInput): HomeView {
  const limits = { ...HOME_LIMITS, ...input.limits };
  const slugOf = new Map(input.projects.map((p) => [p.id, p.slug]));

  const tickets: HomeTicketView[] = input.tickets.slice(0, limits.tickets).map((t) => ({
    id: t.id,
    projectId: t.projectId,
    projectSlug: t.project.slug,
    ref: `${t.project.key}-${t.number}`,
    title: t.title,
    type: t.type,
    status: t.status,
    priority: t.priority,
    updatedAt: t.updatedAt,
  }));

  const approvals: HomeApprovalView[] = input.approvals.slice(0, limits.approvals).map((a) => ({
    id: a.id,
    permissionKey: a.permissionKey,
    type: a.type,
    projectId: a.projectId,
    projectSlug: a.projectId ? slugOf.get(a.projectId) ?? null : null,
    jobId: a.jobId,
    requestedAt: a.requestedAt,
    expiresAt: a.expiresAt,
  }));

  // Blocked jobs first (a human unblocks them), then failures, newest first; a job in both lists shows once.
  const seen = new Set<string>();
  const jobs: HomeJobView[] = [];
  const pendingByJob = new Map<string, number>();
  for (const a of input.approvals) {
    if (a.jobId) pendingByJob.set(a.jobId, (pendingByJob.get(a.jobId) ?? 0) + 1);
  }
  const ranked: Array<{ row: HomeJobRow; reason: 'failed' | 'blocked' }> = [
    ...[...input.blockedJobs].sort(byQueuedDesc).map((j) => ({ row: j, reason: 'blocked' as const })),
    ...[...input.failedJobs].sort(byFinishedDesc).map((j) => ({ row: j, reason: 'failed' as const })),
  ];
  for (const { row, reason } of ranked) {
    if (jobs.length >= limits.jobs) break;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const j = row;
    jobs.push({
      id: j.id,
      projectId: j.projectId,
      projectSlug: j.project.slug,
      feature: j.feature,
      command: j.command,
      state: j.state,
      stateReason: j.stateReason,
      threadTitle: j.threadTitle,
      pendingApprovals: pendingByJob.get(j.id) ?? 0,
      costSpentUsd: j.costSpentUsd,
      resultPrUrl: j.resultPrUrl,
      queuedAt: j.queuedAt,
      finishedAt: j.finishedAt,
      reason,
      canDismiss: reason === 'failed' && (input.dismissableProjectIds?.has(j.projectId) ?? false),
    });
  }

  const missions: HomeMissionView[] = [...input.missions]
    .sort((a, b) => (a.state === b.state ? 0 : a.state === 'PAUSED' ? -1 : 1) || NEWEST_FIRST(a, b))
    .slice(0, limits.missions)
    .map((mission) => ({
      id: mission.id,
      projectId: mission.projectId,
      projectSlug: mission.project.slug,
      name: mission.name,
      state: mission.state,
      reason: mission.stopReason,
      detail: mission.stopDetail,
      openItems: mission.openItems,
    }));

  const projects: HomeProjectView[] = input.projects
    .map((p) => ({
      ...p,
      openTickets: input.openTicketsByProject.get(p.id) ?? 0,
      attentionJobs: input.attentionJobsByProject.get(p.id) ?? 0,
    }))
    .sort((a, b) => b.attentionJobs - a.attentionJobs || b.openTickets - a.openTickets || a.name.localeCompare(b.name));

  const activity = [...input.activity.ticketEvents, ...input.activity.agentEvents, ...input.activity.decisionEvents]
    .sort(NEWEST_FIRST)
    .slice(0, limits.activity)
    .map((e) => ({
      id: e.id,
      eventType: e.eventType,
      projectSlug: slugOf.get(e.projectId) ?? '',
      action: e.action,
      actorId: e.actorId,
      ticketId: e.ticketId,
      actorName: e.actorName,
      ticketRef: e.ticketRef,
      ticketTitle: e.ticketTitle,
      ticketDeleted: e.ticketDeleted,
      createdAt: e.createdAt,
    }));

  return {
    generatedAt: input.now,
    needsYou: {
      tickets,
      ticketsTotal: input.ticketsTotal,
      approvals,
      approvalsTotal: input.approvalsTotal,
      jobs,
      jobsTotal: input.failedJobsTotal + input.blockedJobsTotal,
      missions,
      missionsTotal: input.missionsTotal,
    },
    projects,
    activity,
  };
}
