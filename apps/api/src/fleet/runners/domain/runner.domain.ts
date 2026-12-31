import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { RunnerCapabilities, RunnerDiskUsage } from '../../common/protocol';

export const RUNNER_REPOSITORY = Symbol('RUNNER_REPOSITORY');

export interface EnrollmentRecord {
  id: string;
  labels: string[];
  expiresAt: Date;
  usedAt: Date | null;
  runnerId: string | null;
  createdById: string;
  createdAt: Date;
}

export interface RunnerRecord {
  id: string;
  name: string;
  os: string;
  arch: string;
  labels: string[];
  capacity: number;
  /** S5a: most thread sessions this runner hosts; server-only, the runner never reads it. */
  threadCapacity: number;
  capabilities: unknown;
  daemonVersion: string;
  protocolVersion: number;
  bootId: string;
  bootedAt: Date | null;
  enabled: boolean;
  lastSeenAt: Date;
  /** worktree-cleanup US-003: the last disk measurement the runner reported, or null until it reports one. */
  diskUsage: RunnerDiskUsage | null;
  createdById: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewRunner {
  name: string;
  apiKeyHash: string;
  os: string;
  arch: string;
  labels: string[];
  capabilities: RunnerCapabilities;
  daemonVersion: string;
  protocolVersion: number;
  bootId: string;
  bootedAt: Date;
  lastSeenAt: Date;
  createdById: string;
}

export interface RunnerPatch {
  enabled?: boolean;
  labels?: string[];
  capacity?: number;
  threadCapacity?: number;
}

export interface IRunnerRepository {
  createEnrollment(data: { tokenHash: string; labels: string[]; expiresAt: Date; createdById: string }): Promise<EnrollmentRecord>;
  findEnrollmentPage(page: IPageOption): Promise<IPageResult<EnrollmentRecord>>;
  /** Atomically marks an unused, unexpired token used; null when none matched. */
  consumeEnrollment(tokenHash: string, now: Date): Promise<Pick<EnrollmentRecord, 'id' | 'labels' | 'createdById'> | null>;
  linkEnrollment(enrollmentId: string, runnerId: string): Promise<void>;
  /** #162: deletes consumed rows used before `before` and never-used rows that expired before it. */
  deleteSpentEnrollmentsBefore(before: Date): Promise<number>;
  /** Throws ConflictAppException(fleet.runners) on a duplicate name. */
  createRunner(data: NewRunner): Promise<RunnerRecord>;
  findRunnerById(id: string): Promise<RunnerRecord | null>;
  findRunnerPage(page: IPageOption): Promise<IPageResult<RunnerRecord>>;
  updateRunner(id: string, patch: RunnerPatch): Promise<RunnerRecord>;
  deleteRunner(id: string): Promise<void>;
  /**
   * US-005: stamps the runner's re-probe request; false when no runner has the id. A repeated request
   * only moves the timestamp — the runner's capability reporter queues at most one extra probe.
   */
  requestReprobe(id: string, now: Date): Promise<boolean>;
  /**
   * operator-actions US-009: stamps the operator's restart request; false when no runner has the id. The
   * runner's next sync takes it and clears the column again.
   */
  requestRestart(id: string, now: Date): Promise<boolean>;
  /**
   * operator-actions US-009: clears a restart request the runner will not get, so a later sync cannot
   * deliver a restart the operator has already given up on. Nothing happens for a missing runner.
   */
  clearRestartRequest(id: string): Promise<void>;
  /** Number of the runner's jobs in an active state, as runner or as pin (plan D15). */
  countUnfinishedJobs(runnerId: string): Promise<number>;
  /**
   * SELECT ... FOR UPDATE on the runner row. The delete decision sees a stable row (review m6).
   *
   * Deletion keeps this strongest mode because nothing may reference the row while it goes away.
   */
  lockForUpdate(id: string): Promise<void>;
  /**
   * SELECT ... FOR NO KEY UPDATE on the runner row: the lock an edit takes. It still conflicts with placement's own
   * `FOR UPDATE` runner-row lock (review B1), so the `enabled` read is the state the edit writes from, but it does not
   * conflict with the `FOR KEY SHARE` lock an FK check takes when a concurrent transaction inserts a command that
   * references the runner (review B4: `FOR UPDATE` there deadlocks against a concurrent cancellation).
   */
  lockForNoKeyUpdate(id: string): Promise<void>;
}
