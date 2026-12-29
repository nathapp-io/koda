import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { MissionLimits } from '../mission-limits';

export const MISSION_REPOSITORY = Symbol('MISSION_REPOSITORY');

export type MissionState = 'PENDING' | 'RUNNING' | 'PAUSED' | 'STOPPED' | 'COMPLETED';
export type PhaseOutcome = 'green' | 'red' | 'protected_paths' | 'failed';

export type CheckpointOutcome = 'clean' | 'findings' | 'failed';
export type GateChangeKind =
  | 'deleted_test' | 'skipped_test' | 'fewer_tests' | 'check_config' | 'unreadable_diff'
  | 'protected_unchecked' | 'incomplete_list' | 'more_changes';
export interface GateChange { id: string; kind: GateChangeKind; path: string | null }
export interface CheckpointFinding {
  severity: 'blocker' | 'major' | 'minor';
  source: 'review' | 'ruling' | 'ci' | 'protected';
  text: string;
}

export interface MissionOverview { createdAt: Date; repository: string; openItems: number }

export interface MissionRecord {
  id: string;
  projectId: string;
  repoId: string;
  name: string;
  branch: string;
  planPath: string;
  /** The thread whose spec the plan came from; null for a plan file of the default branch. */
  planThreadId: string | null;
  /** The thread spec version the plan came from; null beside `planThreadId`. */
  planThreadVersion: number | null;
  /** The SHA-256 the stored version carried; null beside `planThreadId`. */
  planSha256: string | null;
  /** The commit koda cut the mission's branch from (US-003); null until it is known. */
  planBaseSha: string | null;
  /** When the mission's branch was found or made ready (US-003). */
  branchReadyAt: Date | null;
  model: string;
  /** The model of the checkpoint's review; null for a mission created before checkpoints. */
  reviewModel: string | null;
  mergeAllowed: boolean;
  costCapUsd: string;
  maxPhases: number;
  phaseTimeoutSec: number;
  /** The full list of protected patterns, set when the mission is created. */
  protectedPaths: string[];
  state: MissionState;
  stopReason: string | null;
  stopDetail: string | null;
  spentUsd: string;
  createdByType: 'USER' | 'AGENT';
  createdById: string;
  approvalRequestId: string | null;
}

export interface PhaseRecord {
  id: string;
  missionId: string;
  number: number;
  attempt: number;
  jobId: string | null;
  outcome: PhaseOutcome | null;
  status: 'done' | 'blocked' | 'plan_complete' | null;
  summary: string | null;
  unverified: string[];
  progressed: boolean;
  headSha: string | null;
  /** The answered items the task of this phase's job holds. */
  givenItemIds: string[];
}

export interface MissionItem {
  id: string;
  missionId: string;
  phaseId: string;
  kind: 'question' | 'needs_person';
  text: string;
  answer: string | null;
  answeredById: string | null;
  deliveredPhase: number | null;
}

export interface CheckpointRecord {
  id: string; missionId: string; number: number; phaseNumber: number;
  headSha: string | null; baseSha: string | null; prNumber: number | null; prUrl: string | null;
  changes: GateChange[]; violations: string[];
  reviewAttempt: number; reviewJobId: string | null; reviewed: boolean;
  findings: CheckpointFinding[]; ciState: 'green' | 'red' | 'none' | null;
  preparedAt: Date | null; ciReadAt: Date | null; waitSince: Date | null;
  outcome: CheckpointOutcome | null; detail: string | null; createdAt: Date; finishedAt: Date | null;
  mergeOutcome: 'merged' | 'blocked' | null; mergeSha: string | null;
}

export type CheckpointPatch = Partial<
  Omit<CheckpointRecord, 'id' | 'missionId' | 'number' | 'phaseNumber' | 'createdAt'>
>;

/**
 * The compare-and-set predicates of a checkpoint write: it lands only while the row still holds the values named and
 * has no outcome. They fence the passes that hold a snapshot from before another pass wrote.
 * `unprepared`: the checkpoint has no head yet; a pass that lost the race to prepare one writes nothing.
 * `ciReadAtBefore`: the last read of CI is null or at or before that instant. It is the claim on one read of the CI:
 * two passes that hold the same checkpoint ask the forge once between them.
 * `waitSinceNull`: no wait for the forge has begun: only the first pass to store one decides when the wait began.
 * `reviewAttempt`, `reviewJobId`, `reviewed`: the checkpoint's review is still the one the pass read, so a delayed
 * attempt cannot overwrite a later one.
 * `ciStateNull`: the CI is not settled yet: an ending by CI lands once.
 */
export interface CheckpointUpdateOptions {
  unprepared?: boolean;
  ciReadAtBefore?: Date;
  waitSinceNull?: boolean;
  reviewAttempt?: number;
  reviewJobId?: string | null;
  reviewed?: boolean;
  ciStateNull?: boolean;
}

export type CreateMission = Pick<MissionRecord,
  | 'projectId' | 'repoId' | 'name' | 'branch' | 'planPath' | 'model' | 'reviewModel' | 'costCapUsd' | 'maxPhases'
  | 'phaseTimeoutSec' | 'protectedPaths' | 'mergeAllowed' | 'createdByType' | 'createdById'
> & {
  approvalRequestId?: string | null;
  planThreadId?: string | null;
  planThreadVersion?: number | null;
  planSha256?: string | null;
  /** The plan text itself: large, kept off `MissionRecord` and read with `IMissionRepository.planText`. */
  planText?: string | null;
};

export type PhaseResult = Pick<PhaseRecord, 'status' | 'summary' | 'unverified' | 'progressed' | 'headSha'> & {
  outcome: PhaseOutcome;
};

export type NewMissionItem = Pick<MissionItem, 'missionId' | 'phaseId' | 'kind' | 'text'>;

export interface MissionStop {
  /** Null for a pause, which only says why in `detail`. */
  reason: string | null;
  detail?: string | null;
}

/** A live job of a stopped mission that nobody asked to cancel. */
export interface OrphanedMissionJob {
  id: string;
  missionId: string;
  missionPhaseId: string | null;
  projectId: string;
}

export type SettledOutcome = 'applied' | 'superseded' | 'terms_changed' | 'mission_ended' | 'floor_passed';
/** `not_approved` is only read, never stored: the request of a change that waits was rejected, expired or cancelled. */
export type ChangeOutcome = SettledOutcome | 'not_approved';

/**
 * A change asked for on the limits of a mission. An outcome of null means it waits for its approval; the reads give
 * `not_approved` to a change whose request can no longer approve it.
 */
export interface MissionChange {
  id: string; missionId: string; before: MissionLimits; after: MissionLimits;
  askedByType: 'USER' | 'AGENT'; askedById: string; approvalRequestId: string | null; approvedById: string | null;
  outcome: ChangeOutcome | null; createdAt: Date; settledAt: Date | null;
}
export type NewMissionChange = Pick<MissionChange, 'missionId' | 'before' | 'after' | 'askedByType' | 'askedById'>;

export interface IMissionRepository {
  /** Throws ConflictAppException when the repository has a live mission or has used the name. */
  create(data: CreateMission): Promise<MissionRecord>;
  findById(id: string): Promise<MissionRecord | null>;
  /** The plan text stored with the mission, or null for a mission that plans from a file. */
  planText(missionId: string): Promise<string | null>;
  /** Stores the base only while none is stored, and answers the one that is stored now. */
  setPlanBase(missionId: string, sha: string): Promise<string>;
  /** Only for a RUNNING mission whose branch is not ready yet; false when it changed nothing. */
  markBranchReady(missionId: string, at: Date): Promise<boolean>;
  setApprovalRequestId(id: string, approvalRequestId: string): Promise<MissionRecord>;
  lockById(id: string): Promise<MissionRecord | null>;
  /** Newest first; `filter.threadId` lists only the missions started from that thread. */
  list(projectId: string, page: IPageOption, filter?: { threadId?: string }): Promise<IPageResult<MissionRecord>>;
  overviews(missionIds: readonly string[]): Promise<ReadonlyMap<string, MissionOverview>>;
  /**
   * What the engine has to look at, ordered by id, starting after `afterId`: the running missions, the paused ones
   * whose open phase has a job, and the stopped ones with an open phase. A job counts whether or not the phase says it.
   */
  listAdvanceable(limit: number, afterId: string | null): Promise<MissionRecord[]>;
  /** Ordered by number, then attempt. */
  phases(missionId: string): Promise<PhaseRecord[]>;
  /** Null when the number and attempt are already claimed. */
  claimPhase(missionId: string, number: number, attempt: number): Promise<PhaseRecord | null>;
  setPhaseJob(phaseId: string, jobId: string): Promise<void>;
  /** The job dispatched for this phase, when the phase row may not say it yet. */
  phaseJobId(phaseId: string): Promise<string | null>;
  phaseClaimedBefore(phaseId: string, before: Date): Promise<boolean>;
  /** Makes the claim as young as `at`, so that the next try waits from there. */
  renewClaim(phaseId: string, at: Date): Promise<void>;
  setGivenItems(phaseId: string, itemIds: readonly string[]): Promise<void>;
  /** What the jobs of the mission have cost, to four decimal places. */
  sumCost(missionId: string): Promise<string>;
  /** Finishes a phase that has no outcome yet; false when it has one. */
  finishPhase(phaseId: string, result: PhaseResult): Promise<boolean>;
  /** Ordered by number. */
  checkpoints(missionId: string): Promise<CheckpointRecord[]>;
  /** Null when the number is already claimed. */
  claimCheckpoint(missionId: string, number: number, phaseNumber: number): Promise<CheckpointRecord | null>;
  /**
   * Changes an open checkpoint only; false when it has an outcome. Every option of `CheckpointUpdateOptions` is a
   * compare-and-set predicate on another field of the row (the preparation head, the CI read time, the wait, the
   * review attempt, job and verdict, the CI state): a pass whose snapshot another pass has changed writes nothing.
   */
  updateCheckpoint(id: string, patch: CheckpointPatch, options?: CheckpointUpdateOptions): Promise<boolean>;
  /** The job dispatched under this review key. */
  reviewJobId(key: string): Promise<string | null>;
  setSpent(id: string, spentUsd: string): Promise<void>;
  /** Changes the state only from one of `from`; false when the mission was in none of them. */
  setState(id: string, from: MissionState[], to: MissionState, stop?: MissionStop): Promise<boolean>;
  /** Stores the items and answers them with their ids, in the order they were given. */
  addItems(items: readonly NewMissionItem[]): Promise<MissionItem[]>;
  /** Oldest first. */
  items(missionId: string): Promise<MissionItem[]>;
  /** The first answer stands; false when the item is not of this mission or already answered. */
  answerItem(missionId: string, itemId: string, input: { answer: string; answeredById: string }): Promise<boolean>;
  undeliveredAnswers(missionId: string): Promise<MissionItem[]>;
  markDelivered(itemIds: readonly string[], phaseNumber: number): Promise<void>;
  /** `disabled` is a disabled user, or an agent that is not active. A deleted agent does not exist. */
  creatorAccess(creator: Pick<MissionRecord, 'createdByType' | 'createdById'>): Promise<{ exists: boolean; disabled: boolean }>;
  /** Pending missions whose approval request can no longer approve them. */
  listUnapproved(limit: number): Promise<{ id: string; createdByType: MissionRecord['createdByType']; createdById: string }[]>;
  askClosedWithoutApproval(missionId: string): Promise<boolean>;
  listOrphanedJobs(limit: number): Promise<OrphanedMissionJob[]>;
  createChange(data: NewMissionChange): Promise<MissionChange>;
  setChangeRequest(changeId: string, approvalRequestId: string): Promise<void>;
  /** Newest first, at most 50. */
  changes(missionId: string): Promise<MissionChange[]>;
  /** The change that still waits for its approval, or null. */
  openChange(missionId: string): Promise<MissionChange | null>;
  /** Only while the change has no outcome; false when it has one. */
  settleChange(changeId: string, outcome: SettledOutcome, settledAt: Date, approvedById?: string | null): Promise<boolean>;
  setLimits(missionId: string, limits: MissionLimits): Promise<void>;
}
