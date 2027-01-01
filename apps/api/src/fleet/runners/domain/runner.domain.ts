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

export interface RunnerLeftoverState {
  id: string;
  name: string;
  enabled: boolean;
  lastSeenAt: Date;
  capabilities: unknown;
  leftovers: unknown;
  leftoversAt: Date | null;
  leftoverStopJobIds: string[];
  leftoverStopRequestedAt: Date | null;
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
  /** US-011: read report and stop queue after the caller locks the runner row. */
  findLeftoverState(id: string): Promise<RunnerLeftoverState | null>;
  findRunnerPage(page: IPageOption): Promise<IPageResult<RunnerRecord>>;
  updateRunner(id: string, patch: RunnerPatch): Promise<RunnerRecord>;
  deleteRunner(id: string): Promise<void>;
  /**
   * US-005: stamps the runner's re-probe request; false when no runner has the id. A repeated request
   * only moves the timestamp — the runner's capability reporter queues at most one extra probe.
   */
  requestReprobe(id: string, now: Date): Promise<boolean>;
  /**
   * operator-actions US-009: stamps the operator's restart request for the boot the runner runs now; false when no
   * runner has the id. The runner's next sync takes it and clears the columns again.
   */
  requestRestart(id: string, now: Date, bootId: string): Promise<boolean>;
  /**
   * operator-actions US-009: moves the runner's restart watermark to `at` — durable deduplication evidence that
   * outlives the purge of the action log (review B4). Written in the transaction that stores the action.
   */
  markRestartStarted(id: string, at: Date): Promise<void>;
  /**
   * operator-actions US-009: clears the restart request stamped at `requestedAt` — the one the settling action made
   * — so a later sync cannot deliver a restart the operator has already given up on. A request another cancel
   * episode stamped meanwhile stays where it is. Nothing happens for a missing runner.
   */
  clearRestartRequest(id: string, requestedAt: Date): Promise<void>;
  /** US-011: persist one deduplicated stop request and its request time on the locked runner row. */
  requestLeftoverStop(id: string, jobIds: string[], now: Date): Promise<void>;
  /** US-011: remove one pending stop id; clear the timestamp only when no stop ids remain. */
  clearLeftoverStop(id: string, jobIds: string[], requestedAt: Date | null): Promise<void>;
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
