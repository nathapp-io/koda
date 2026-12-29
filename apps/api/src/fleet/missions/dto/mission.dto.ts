import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import type {
  ChangeOutcome, CheckpointFinding, CheckpointOutcome, CheckpointRecord, GateChange, MissionChange, MissionItem,
  MissionRecord, MissionState, PhaseOutcome, PhaseRecord,
} from '../domain/mission.domain';
import {
  ANSWER_MAX_CHARS, MISSION_MAX_PHASES, MISSION_PHASE_MINUTES, PLAN_PATH_MAX_CHARS, PLAN_THREAD_ID_MAX_CHARS,
} from '../mission-input';
import { PROTECTED_EXTRA_MAX_ENTRIES, PROTECTED_PATTERN_MAX_CHARS } from '../protected-paths';

/** A plan that comes from a stored version of a thread's spec. */
export class MissionPlanThreadDto {
  @ApiProperty({ maxLength: PLAN_THREAD_ID_MAX_CHARS })
  @IsString() @IsNotEmpty() @MaxLength(PLAN_THREAD_ID_MAX_CHARS)
  threadId!: string;

  @ApiProperty({ minimum: 1, description: "The stored version of the thread's spec" })
  @IsInt() @Min(1)
  version!: number;
}

export class CreateMissionDto {
  @ApiProperty({ maxLength: 64 })
  @IsString() @IsNotEmpty() @MaxLength(64)
  repoId!: string;

  @ApiProperty({ pattern: '^[a-z0-9][a-z0-9-]{0,47}$', description: 'The mission builds the branch mission/<name>' })
  @IsString() @IsNotEmpty() @MaxLength(48)
  name!: string;

  @ApiPropertyOptional({ maxLength: PLAN_PATH_MAX_CHARS, description: 'A file of the default branch; given without planThread' })
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(PLAN_PATH_MAX_CHARS)
  planPath?: string;

  @ApiPropertyOptional({
    type: () => MissionPlanThreadDto, description: 'A stored version of a thread spec; given without planPath',
  })
  @IsOptional() @ValidateNested() @Type(() => MissionPlanThreadDto)
  planThread?: MissionPlanThreadDto;

  @ApiProperty({ description: 'The model of the phases; native agents only' })
  @IsString() @IsNotEmpty() @MaxLength(200)
  model!: string;

  @ApiProperty({ description: 'The model of the review; native agents only and not the model of the phases' })
  @IsString() @IsNotEmpty() @MaxLength(200)
  reviewModel!: string;

  @ApiProperty({ description: 'USD, at most 1000 with four decimal places' })
  @IsNumber()
  costCapUsd!: number;

  @ApiPropertyOptional({ minimum: MISSION_MAX_PHASES.min, maximum: MISSION_MAX_PHASES.max, default: MISSION_MAX_PHASES.default })
  @IsOptional() @IsInt() @Min(MISSION_MAX_PHASES.min) @Max(MISSION_MAX_PHASES.max)
  maxPhases?: number;

  @ApiPropertyOptional({ minimum: MISSION_PHASE_MINUTES.min, maximum: MISSION_PHASE_MINUTES.max, default: MISSION_PHASE_MINUTES.default })
  @IsOptional() @IsInt() @Min(MISSION_PHASE_MINUTES.min) @Max(MISSION_PHASE_MINUTES.max)
  minutesPerPhase?: number;

  @ApiPropertyOptional({
    type: [String], maxItems: PROTECTED_EXTRA_MAX_ENTRIES,
    description: 'Patterns a phase may not change, added to the default list',
  })
  @IsOptional() @IsArray() @ArrayMaxSize(PROTECTED_EXTRA_MAX_ENTRIES)
  @IsString({ each: true }) @MaxLength(PROTECTED_PATTERN_MAX_CHARS, { each: true })
  protectedPaths?: string[];
}

export class PlanFileListDto {
  @ApiProperty() ref!: string;
  @ApiProperty({ type: [String] }) files!: string[];
  @ApiProperty() truncated!: boolean;
}

export class AnswerMissionItemDto {
  @ApiProperty({ maxLength: ANSWER_MAX_CHARS })
  @IsString() @IsNotEmpty() @MaxLength(ANSWER_MAX_CHARS)
  answer!: string;
}

export class MissionCreatorDto {
  @ApiProperty({ enum: ['USER', 'AGENT'] }) declare type: 'USER' | 'AGENT';
  @ApiProperty() declare id: string;
}

/** The four values of a mission's limits: its budget, its number of phases and its two models. */
export class MissionLimitsDto {
  @ApiProperty({ type: String, description: 'Decimal as string' }) declare costCapUsd: string;
  @ApiProperty() declare maxPhases: number;
  @ApiProperty() declare model: string;
  @ApiPropertyOptional({ type: String, nullable: true }) declare reviewModel: string | null;
}

/** What a caller sends to change the limits of a mission: a field that is absent keeps its value. */
export class ChangeMissionLimitsDto {
  @ApiPropertyOptional({ description: 'USD; a raising value needs a person approval' })
  @IsOptional() @IsNumber()
  costCapUsd?: number;

  @ApiPropertyOptional({ description: 'A raising value needs a person approval' })
  @IsOptional() @IsNumber()
  maxPhases?: number;

  @ApiPropertyOptional({ description: 'The model of the phases; native agents only' })
  @IsOptional() @IsString() @MaxLength(200)
  model?: string;

  @ApiPropertyOptional({ description: 'The model of the review; native agents only and not the model of the phases' })
  @IsOptional() @IsString() @MaxLength(200)
  reviewModel?: string;
}

/** A change asked for on the limits of a mission, as the API answers it. */
export class MissionChangeDto {
  @ApiProperty() declare id: string;
  @ApiProperty({ type: () => MissionLimitsDto }) declare before: MissionLimitsDto;
  @ApiProperty({ type: () => MissionLimitsDto }) declare after: MissionLimitsDto;
  @ApiProperty({ type: () => MissionCreatorDto, description: 'Who asked for the change' })
  declare askedBy: MissionCreatorDto;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'The approval request of a change that waits' })
  declare approvalRequestId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Who approved the change' })
  declare approvedById: string | null;
  @ApiPropertyOptional({
    type: String, nullable: true,
    enum: ['applied', 'superseded', 'terms_changed', 'mission_ended', 'floor_passed', 'not_approved'],
    description: 'Null while it waits for approval; not_approved is read, never stored',
  })
  declare outcome: ChangeOutcome | null;
  @ApiProperty({ type: String, format: 'date-time' }) declare createdAt: Date;
  @ApiPropertyOptional({ type: String, nullable: true, format: 'date-time' }) declare settledAt: Date | null;

  static from(change: MissionChange): MissionChangeDto {
    const { missionId: _missionId, askedByType, askedById, ...fields } = change;
    return Object.assign(new MissionChangeDto(), fields, { askedBy: { type: askedByType, id: askedById } });
  }
}

export class MissionPhaseDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare number: number;
  @ApiProperty() declare attempt: number;
  @ApiPropertyOptional({ type: String, nullable: true }) declare jobId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['green', 'red', 'protected_paths', 'failed'] })
  declare outcome: PhaseOutcome | null;
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['done', 'blocked', 'plan_complete'] })
  declare status: PhaseRecord['status'];
  @ApiPropertyOptional({ type: String, nullable: true }) declare summary: string | null;
  @ApiProperty({ type: [String] }) declare unverified: string[];
  @ApiProperty() declare progressed: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) declare headSha: string | null;

  static from(record: PhaseRecord): MissionPhaseDto {
    const { missionId: _missionId, givenItemIds: _givenItemIds, ...fields } = record;
    return Object.assign(new MissionPhaseDto(), fields);
  }
}

export class MissionItemDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare phaseId: string;
  @ApiProperty({ enum: ['question', 'needs_person'] }) declare kind: MissionItem['kind'];
  @ApiProperty() declare text: string;
  @ApiPropertyOptional({ type: String, nullable: true }) declare answer: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare answeredById: string | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) declare deliveredPhase: number | null;

  static from(record: MissionItem): MissionItemDto {
    const { missionId: _missionId, ...fields } = record;
    return Object.assign(new MissionItemDto(), fields);
  }
}

export class MissionCheckpointDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare number: number;
  @ApiProperty() declare phaseNumber: number;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'The reviewed commit; null until prepared' })
  declare headSha: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'The merge base with the default branch' })
  declare baseSha: string | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) declare prNumber: number | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare prUrl: string | null;
  @ApiProperty({ type: 'array', items: { type: 'object' }, description: 'What can weaken a check' })
  declare changes: GateChange[];
  @ApiProperty({ type: [String], description: 'Protected paths that differ' }) declare violations: string[];
  @ApiProperty() declare reviewAttempt: number;
  @ApiPropertyOptional({ type: String, nullable: true }) declare reviewJobId: string | null;
  @ApiProperty() declare reviewed: boolean;
  @ApiProperty({ type: 'array', items: { type: 'object' }, description: "The review's findings and koda's own" })
  declare findings: CheckpointFinding[];
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['green', 'red', 'none'] })
  declare ciState: CheckpointRecord['ciState'];
  @ApiPropertyOptional({ type: String, nullable: true, format: 'date-time' }) declare preparedAt: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['clean', 'findings', 'failed'] })
  declare outcome: CheckpointOutcome | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare detail: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['merged', 'blocked'] })
  declare mergeOutcome: CheckpointRecord['mergeOutcome'];
  @ApiPropertyOptional({ type: String, nullable: true }) declare mergeSha: string | null;
  @ApiProperty({ type: String, format: 'date-time' }) declare createdAt: Date;
  @ApiPropertyOptional({ type: String, nullable: true, format: 'date-time' }) declare finishedAt: Date | null;

  static from(record: CheckpointRecord): MissionCheckpointDto {
    const { missionId: _missionId, ciReadAt: _ciReadAt, waitSince: _waitSince, ...fields } = record;
    return Object.assign(new MissionCheckpointDto(), fields);
  }
}

export class MissionDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare projectId: string;
  @ApiProperty() declare repoId: string;
  @ApiProperty() declare name: string;
  @ApiProperty() declare branch: string;
  @ApiProperty() declare planPath: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'The thread the plan came from' })
  declare planThreadId: string | null;
  @ApiPropertyOptional({ type: Number, nullable: true, description: "The version of the thread's spec" })
  declare planThreadVersion: number | null;
  @ApiProperty() declare model: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Null for a mission created before checkpoints' })
  declare reviewModel: string | null;
  @ApiProperty() declare mergeAllowed: boolean;
  @ApiProperty({ type: String, description: 'Decimal as string' }) declare costCapUsd: string;
  @ApiProperty({ type: String, description: 'Decimal as string' }) declare spentUsd: string;
  @ApiProperty() declare maxPhases: number;
  @ApiProperty() declare minutesPerPhase: number;
  @ApiProperty({ type: [String] }) declare protectedPaths: string[];
  @ApiProperty({ enum: ['PENDING', 'RUNNING', 'PAUSED', 'STOPPED', 'COMPLETED'] }) declare state: MissionState;
  @ApiPropertyOptional({ type: String, nullable: true }) declare stopReason: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare stopDetail: string | null;
  @ApiProperty({ type: MissionCreatorDto }) declare createdBy: MissionCreatorDto;
  @ApiPropertyOptional({ type: String, nullable: true }) declare approvalRequestId: string | null;

  static from(record: MissionRecord): MissionDto {
    return Object.assign(new MissionDto(), missionFields(record));
  }
}

export class MissionListItemDto extends MissionDto {
  @ApiProperty({ type: String, format: 'date-time' }) declare createdAt: Date;
  @ApiProperty() declare repository: string;
  @ApiProperty() declare openItems: number;
}

/** The mission after the change, and the change itself. */
export class MissionLimitsResultDto {
  @ApiProperty({ type: () => MissionDto }) declare mission: MissionDto;
  @ApiProperty({ type: () => MissionChangeDto }) declare change: MissionChangeDto;

  static of(result: { mission: MissionRecord; change: MissionChange }): MissionLimitsResultDto {
    return Object.assign(new MissionLimitsResultDto(), {
      mission: MissionDto.from(result.mission), change: MissionChangeDto.from(result.change),
    });
  }
}

export class MissionDetailDto extends MissionListItemDto {
  @ApiProperty({ type: () => [MissionPhaseDto] }) declare phases: MissionPhaseDto[];
  @ApiProperty({ type: () => [MissionItemDto] }) declare items: MissionItemDto[];
  @ApiProperty({ type: () => [MissionCheckpointDto] }) declare checkpoints: MissionCheckpointDto[];
  @ApiProperty({ type: () => [MissionChangeDto], description: 'Newest first' }) declare changes: MissionChangeDto[];
  @ApiProperty({ type: String, nullable: true, enum: ['budget', 'max_phases'] }) declare limitReached: 'budget' | 'max_phases' | null;

  static of(detail: {
    mission: MissionRecord; phases: PhaseRecord[]; items: MissionItem[]; checkpoints: CheckpointRecord[];
    overview: { createdAt: Date; repository: string; openItems: number }; limitReached: 'budget' | 'max_phases' | null;
    changes: MissionChange[];
  }): MissionDetailDto {
    return Object.assign(new MissionDetailDto(), missionFields(detail.mission), detail.overview, {
      phases: detail.phases.map((phase) => MissionPhaseDto.from(phase)),
      items: detail.items.map((item) => MissionItemDto.from(item)),
      checkpoints: detail.checkpoints.map((checkpoint) => MissionCheckpointDto.from(checkpoint)),
      changes: detail.changes.map((change) => MissionChangeDto.from(change)),
      limitReached: detail.limitReached,
    });
  }
}

export class MissionPageDto {
  @ApiProperty({ type: () => [MissionListItemDto] }) declare records: MissionListItemDto[];
  @ApiProperty() declare total: number;
  @ApiProperty() declare current: number;
  @ApiProperty() declare size: number;
  @ApiProperty() declare hasNext: boolean;
  @ApiProperty() declare hasPrev: boolean;
}

function missionFields(record: MissionRecord) {
  // The plan hash, its base commit and the branch readiness are internal: no mission answer carries them.
  const {
    phaseTimeoutSec, createdByType, createdById, protectedPaths,
    planSha256: _planSha256, planBaseSha: _planBaseSha, branchReadyAt: _branchReadyAt, ...fields
  } = record;
  return {
    ...fields,
    protectedPaths: [...protectedPaths],
    minutesPerPhase: phaseTimeoutSec / 60,
    createdBy: { type: createdByType, id: createdById },
  };
}
