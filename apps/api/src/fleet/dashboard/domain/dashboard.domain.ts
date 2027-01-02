import type {
  DashboardJobRow, DashboardQueuedJobRow, DashboardRecentRow, DashboardRunnerRow, DashboardScope, IgnoredCancel, JobLeftover, PendingSummary,
} from '../dashboard.types';
import type { ActiveJobRef } from '../../jobs/domain/fleet-job.domain';

export const DASHBOARD_REPOSITORY = Symbol('DASHBOARD_REPOSITORY');

/** A runner row before its capabilities are re-validated (spec §1.4). */
export interface RawRunnerRow extends Omit<DashboardRunnerRow, 'capabilities'> {
  capabilities: unknown;
}

/** S2b (c) spec §1.3: plain, non-locking reads. Scoped reads skip soft-deleted projects. */
export interface IDashboardRepository {
  /** Every runner, ordered by name then id. */
  findRunners(): Promise<RawRunnerRow[]>;
  /** Every runner-held job (ASSIGNED, RUNNING, UPLOADING) across all projects, with the project and bash mode the trust-domain rule reads (US-004). */
  findHeldRefs(): Promise<ActiveJobRef[]>;
  /**
   * US-002: ASSIGNED or RUNNING jobs with a runner whose cancel was requested before `before`, oldest request first.
   * Bounded by what runners hold, like `findHeldRefs`.
   */
  findIgnoredCancels(before: Date): Promise<IgnoredCancel[]>;
  /** Active jobs in scope, oldest queuedAt first then id; at most `limit`. */
  findActiveJobs(scope: DashboardScope, limit: number, viewerId: string): Promise<DashboardJobRow[]>;
  /** The globally oldest QUEUED jobs (any project, soft-deleted included): the window fillRunner scans (D407). */
  findQueuedWindow(limit: number): Promise<DashboardQueuedJobRow[]>;
  /** Terminal jobs in scope with finishedAt >= finishedSince, newest first then id; at most `limit`. */
  findRecentJobs(scope: DashboardScope, finishedSince: Date, limit: number, viewerId: string): Promise<DashboardRecentRow[]>;
  /** Count per active state in scope. States with no job are absent. */
  countActiveByState(scope: DashboardScope): Promise<Map<string, number>>;
  /** Pending approvals per job (status pending, jobId set). Jobs with none are absent. */
  pendingSummaryByJob(jobIds: readonly string[]): Promise<PendingSummary[]>;
  /**
   * operator-leftovers US-010: the entries of the stored reports of the enabled runners whose capabilities
   * have `leftovers`, whose job exists in the scope, has a project that is not deleted, is terminal and
   * finished before `finishedBefore`. The oldest first, then by job id, at most `limit`.
   */
  findLeftovers(scope: DashboardScope, finishedBefore: Date, limit: number): Promise<JobLeftover[]>;
}
