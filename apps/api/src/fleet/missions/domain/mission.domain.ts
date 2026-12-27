import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';

export const MISSION_REPOSITORY = Symbol('MISSION_REPOSITORY');

export type MissionState = 'PENDING' | 'RUNNING' | 'PAUSED' | 'STOPPED' | 'COMPLETED';
export type PhaseOutcome = 'green' | 'red' | 'protected_paths' | 'failed';

export interface MissionRecord {
  id: string;
  projectId: string;
  repoId: string;
  name: string;
  branch: string;
  planPath: string;
  model: string;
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

export type CreateMission = Pick<MissionRecord,
  | 'projectId' | 'repoId' | 'name' | 'branch' | 'planPath' | 'model' | 'costCapUsd' | 'maxPhases'
  | 'phaseTimeoutSec' | 'protectedPaths' | 'createdByType' | 'createdById'
> & { approvalRequestId?: string | null };

export type PhaseResult = Pick<PhaseRecord, 'status' | 'summary' | 'unverified' | 'progressed' | 'headSha'> & {
  outcome: PhaseOutcome;
};

export type NewMissionItem = Pick<MissionItem, 'missionId' | 'phaseId' | 'kind' | 'text'>;

export interface MissionStop {
  reason: string;
  detail?: string | null;
}

export interface IMissionRepository {
  /** Throws ConflictAppException when the repository has a live mission or has used the name. */
  create(data: CreateMission): Promise<MissionRecord>;
  findById(id: string): Promise<MissionRecord | null>;
  setApprovalRequestId(id: string, approvalRequestId: string): Promise<MissionRecord>;
  lockById(id: string): Promise<MissionRecord | null>;
  list(projectId: string, page: IPageOption): Promise<IPageResult<MissionRecord>>;
  /** Running missions ordered by id, starting after `afterId`. */
  listAdvanceable(limit: number, afterId: string | null): Promise<MissionRecord[]>;
  /** Ordered by number, then attempt. */
  phases(missionId: string): Promise<PhaseRecord[]>;
  /** Null when the number and attempt are already claimed. */
  claimPhase(missionId: string, number: number, attempt: number): Promise<PhaseRecord | null>;
  setPhaseJob(phaseId: string, jobId: string): Promise<void>;
  finishPhase(phaseId: string, result: PhaseResult): Promise<void>;
  setSpent(id: string, spentUsd: string): Promise<void>;
  /** Changes the state only from one of `from`; false when the mission was in none of them. */
  setState(id: string, from: MissionState[], to: MissionState, stop?: MissionStop): Promise<boolean>;
  addItems(items: readonly NewMissionItem[]): Promise<void>;
  /** Oldest first. */
  items(missionId: string): Promise<MissionItem[]>;
  /** The first answer stands; false when the item is not of this mission or already answered. */
  answerItem(missionId: string, itemId: string, input: { answer: string; answeredById: string }): Promise<boolean>;
  undeliveredAnswers(missionId: string): Promise<MissionItem[]>;
  markDelivered(itemIds: readonly string[], phaseNumber: number): Promise<void>;
}
