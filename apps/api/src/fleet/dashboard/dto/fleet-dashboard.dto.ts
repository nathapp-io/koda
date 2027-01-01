import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SECRET_LEVELS, type SecretLevel } from '../../../config/secret-stores.config';
import { CI_RUN_BLOCKED_BY } from '../../ci-runs/ci-run.domain';
import { CI_SYNC_FAILURES, type CiSyncFailure } from '../../ci-sync/ci-target.domain';
import type { MisfitReason } from '../../jobs/placement-rules';
import type {
  DashboardActiveJobView, DashboardCountsView, DashboardCredentialView, DashboardRecentJobView, DashboardRunnerView, DashboardView,
} from '../dashboard-view';
import { UNDEPLOYED_STATES, type UndeployedState } from '../../release-watch/release-watch.domain';
import {
  ATTENTION_KINDS, AttentionItem, AttentionKind, AttentionReason, CI_RUN_ATTENTION_STATES, CiRunAttention, CiRunAttentionState,
  CONDITION_TYPES, ConditionType, CREDENTIAL_WHY, CredentialWhy, EnvironmentAttention, MISFIT_REASONS, ReleaseAttention, RunnerCondition,
  SECRET_STORE_STATES, SecretStoreState, SEVERITIES, Severity, SUBJECT_TYPES, SubjectType, UNPLACEABLE_VERDICTS, UnplaceableVerdict,
} from '../dashboard.types';

const USD = { example: '0.42', description: 'Decimal as string' };
const DATE = { format: 'date-time' } as const;
const NULLABLE_DATE = { type: String, format: 'date-time', nullable: true } as const;
const NULLABLE_STRING = { type: String, nullable: true } as const;

export class DashboardCountsDto implements DashboardCountsView {
  @ApiProperty() runnersOnline: number;
  @ApiProperty() runnersTotal: number;
  @ApiProperty({ description: 'QUEUED jobs in scope (not capped)' }) queued: number;
  @ApiProperty({ description: 'ASSIGNED + RUNNING + UPLOADING jobs in scope (not capped)' }) running: number;
  @ApiProperty() attention: number;
}

export class DashboardCredentialDto implements DashboardCredentialView {
  @ApiProperty() providerId: string;
  @ApiProperty({ description: "nax's verdict (ignores OAuth access-token expiry)" }) available: boolean;
  @ApiProperty({ type: String, enum: ['api-key', 'oauth'], nullable: true }) kind: 'api-key' | 'oauth' | null;
  @ApiProperty(NULLABLE_DATE) expiresAt: string | null;
  @ApiProperty() expired: boolean;
}

export class DashboardRunnerDto implements DashboardRunnerView {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty({ enum: ['darwin', 'linux'] }) os: string;
  @ApiProperty({ enum: ['arm64', 'x64'] }) arch: string;
  @ApiProperty({ type: [String] }) labels: string[];
  @ApiProperty() enabled: boolean;
  @ApiProperty({ description: 'Synced within FLEET_RUNNER_OFFLINE_SEC' }) online: boolean;
  @ApiProperty(DATE) lastSeenAt: string;
  @ApiProperty() capacity: number;
  @ApiProperty({ description: 'Runner-held jobs of every project' }) activeJobs: number;
  @ApiProperty({ ...NULLABLE_STRING, description: 'Global admin scope only; null in project scope or when capabilities are unreadable' }) naxVersion: string | null;
  @ApiProperty({ ...NULLABLE_STRING, description: 'Global admin scope only' }) daemonVersion: string | null;
  @ApiProperty({ type: [DashboardCredentialDto], description: 'Global admin scope only; empty in project scope' }) credentials: DashboardCredentialDto[];
}

export class DashboardActiveJobDto implements DashboardActiveJobView {
  @ApiProperty() id: string;
  @ApiProperty() projectSlug: string;
  @ApiProperty({ example: 'acme/app' }) repo: string;
  @ApiProperty() feature: string;
  @ApiProperty({ type: String, nullable: true }) threadTitle: string | null;
  @ApiProperty({ enum: ['RUN', 'PLAN'] }) command: string;
  @ApiProperty({ enum: ['QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING'] }) state: string;
  @ApiProperty(NULLABLE_STRING) runnerId: string | null;
  @ApiProperty(NULLABLE_STRING) runnerName: string | null;
  @ApiProperty(NULLABLE_STRING) currentStoryId: string | null;
  @ApiProperty(NULLABLE_STRING) currentPhase: string | null;
  @ApiProperty({ type: Number, nullable: true, description: 'Stories with status passed; null when unknown or truncated' }) storiesDone: number | null;
  @ApiProperty({ type: Number, nullable: true }) storiesTotal: number | null;
  @ApiProperty(USD) costSpentUsd: string;
  @ApiProperty(USD) maxCostUsd: string;
  @ApiProperty(DATE) queuedAt: string;
  @ApiProperty(NULLABLE_DATE) startedAt: string | null;
  @ApiProperty(NULLABLE_DATE) lastHeartbeatAt: string | null;
  @ApiProperty() pendingApprovals: number;
}

export class DashboardRecentJobDto implements DashboardRecentJobView {
  @ApiProperty() id: string;
  @ApiProperty() projectSlug: string;
  @ApiProperty({ example: 'acme/app' }) repo: string;
  @ApiProperty() feature: string;
  @ApiProperty({ type: String, nullable: true }) threadTitle: string | null;
  @ApiProperty({ enum: ['RUN', 'PLAN'] }) command: string;
  @ApiProperty({ enum: ['COMPLETED', 'FAILED', 'ESCALATED', 'CRASHED', 'CANCELLED'] }) state: string;
  @ApiProperty(NULLABLE_STRING) stateReason: string | null;
  @ApiProperty(NULLABLE_STRING) runnerName: string | null;
  @ApiProperty(USD) costSpentUsd: string;
  @ApiProperty(NULLABLE_DATE) startedAt: string | null;
  @ApiProperty(DATE) finishedAt: string;
  @ApiProperty(NULLABLE_STRING) resultPrUrl: string | null;
}

export class AttentionReasonDto implements AttentionReason {
  @ApiProperty() runnerName: string;
  @ApiProperty({ enum: MISFIT_REASONS }) reason: MisfitReason;
}

/** US-006: the CI run of a `ci_timed_out` item. */
export class AttentionCiRunDto implements CiRunAttention {
  @ApiProperty({ example: 'acme/app' }) repo: string;
  @ApiProperty() prNumber: number;
  @ApiProperty() url: string;
  @ApiProperty({ type: [String], description: 'The jobs that hit their time limit' }) jobs: string[];
  @ApiProperty({ enum: CI_RUN_BLOCKED_BY, nullable: true, description: 'What stopped the run from being rerun' }) blockedBy: 'failure' | 'cancelled' | null;
  @ApiProperty({ enum: CI_RUN_ATTENTION_STATES, description: 'timed_out at attempt 1, rerunning at a higher attempt that is not completed, else failed_again' }) state: CiRunAttentionState;
}

/** US-008: the release a `work_unreleased` item waits for. */
export class AttentionReleaseDto implements ReleaseAttention {
  @ApiProperty({ example: 'v1.2.0' }) tag: string;
  @ApiProperty({ description: 'Commits the release does not carry' }) commits: number;
  @ApiProperty({ description: 'The comparison of the tag with the repository\'s default branch' }) url: string;
}

/** US-008: the environment of a `release_undeployed` item. Its address is in no item. */
export class AttentionEnvironmentDto implements EnvironmentAttention {
  @ApiProperty({ enum: UNDEPLOYED_STATES, description: 'unread once its version was not read for 24 hours, else behind' }) state: UndeployedState;
  @ApiProperty(NULLABLE_STRING) version: string | null;
  @ApiProperty({ ...NULLABLE_STRING, description: 'The release koda last stored for the repository' }) tag: string | null;
}

/** operator-leftovers US-010: what a `job_leftover` item reports the finished job left behind. */
export class AttentionLeftoverDto implements NonNullable<AttentionItem['leftover']> {
  @ApiProperty({ description: 'How many processes of the job were still running' }) processes: number;
  @ApiProperty({ type: [String], description: 'At most 5 different program names, in alphabetical order' }) programs: string[];
}

export class RunnerConditionDto implements RunnerCondition {
  @ApiProperty({ enum: CONDITION_TYPES, description: 'Project scope sees only offline and configuration' }) type: ConditionType;
  @ApiPropertyOptional({ description: 'offline: runner-held jobs of every project' }) jobsHeld?: number;
  @ApiPropertyOptional({ description: 'unresponsive: how many cancels the runner has not answered (global admin scope only)' }) ignoredCancels?: number;
  @ApiPropertyOptional({ description: 'credential (global admin scope only)' }) providerId?: string;
  @ApiPropertyOptional({ enum: CREDENTIAL_WHY }) why?: CredentialWhy;
  @ApiPropertyOptional({ description: 'stale_nax: this runner (global admin scope only)' }) version?: string;
  @ApiPropertyOptional({ description: 'stale_nax: newest online core version (global admin scope only)' }) latest?: string;
  @ApiPropertyOptional({ description: 'interaction: the plugin nax could not start (global admin scope only)' }) plugin?: string;
  @ApiPropertyOptional({ description: 'interaction: nax error code (global admin scope only)' }) code?: string;
  @ApiPropertyOptional({ description: 'interaction: the profile; absent means the base config (global admin scope only)' }) profile?: string;
}

/** Spec §2: flat; fields beyond `since` belong to one kind each. Clients word it; the API sends no prose. */
export class AttentionItemDto implements AttentionItem {
  @ApiProperty({ description: '`${kind}:${subjectId}`, stable across polls' }) key: string;
  @ApiProperty({ enum: ATTENTION_KINDS }) kind: AttentionKind;
  @ApiProperty({ enum: SEVERITIES }) severity: Severity;
  @ApiProperty({ enum: SUBJECT_TYPES }) subjectType: SubjectType;
  @ApiProperty() subjectId: string;
  @ApiProperty({ description: 'Job feature, runner name, secret store id, secret name, CI target name or heartbeat name' }) subjectName: string;
  @ApiProperty({ ...NULLABLE_STRING, description: 'null for runner, secret store and heartbeat items and for a GLOBAL secret' }) projectSlug: string | null;
  @ApiProperty({ ...NULLABLE_DATE, description: 'When the condition started; null when unknown' }) since: string | null;
  @ApiPropertyOptional({ enum: ['starting', 'running'] }) stage?: 'starting' | 'running';
  @ApiPropertyOptional() silentSec?: number;
  @ApiPropertyOptional({ description: 'job_long: how long the job has been running (from `startedAt`)' }) runningSec?: number;
  @ApiPropertyOptional(NULLABLE_STRING) runnerName?: string | null;
  @ApiPropertyOptional() pending?: number;
  @ApiPropertyOptional() oldestSec?: number;
  @ApiPropertyOptional({ enum: UNPLACEABLE_VERDICTS }) verdict?: UnplaceableVerdict;
  @ApiPropertyOptional({ type: [AttentionReasonDto], description: 'At most 20, by runner name' }) reasons?: AttentionReasonDto[];
  @ApiPropertyOptional() reasonsTotal?: number;
  @ApiPropertyOptional({ type: [RunnerConditionDto] }) conditions?: RunnerConditionDto[];
  @ApiPropertyOptional({ description: 'secret_store_unavailable (global admin scope only)' }) storeId?: string;
  @ApiPropertyOptional({ enum: SECRET_STORE_STATES, description: 'secret_store_unavailable' }) state?: SecretStoreState;
  @ApiPropertyOptional({ enum: SECRET_LEVELS, isArray: true, description: 'secret_store_unavailable: the levels bound to the store' }) levels?: SecretLevel[];
  @ApiPropertyOptional({ enum: CI_SYNC_FAILURES, description: 'ci_sync_failed: why the oldest failed copy failed' }) failure?: CiSyncFailure;
  @ApiPropertyOptional({ description: 'ci_sync_failed: how many copies have failed' }) failedTargets?: number;
  @ApiPropertyOptional({ type: [String], description: 'ci_sync_failed: at most 3 repositories of the failed copies' }) repos?: string[];
  @ApiPropertyOptional({ enum: ['late', 'failed'], description: 'heartbeat_late (global admin scope only): why the heartbeat is reported' }) heartbeat?: 'late' | 'failed';
  @ApiPropertyOptional({ ...NULLABLE_STRING, description: 'heartbeat_late: when the heartbeat last pinged; null when it never did' }) lastPingAt?: string | null;
  @ApiPropertyOptional({ type: AttentionCiRunDto, description: 'ci_timed_out: the run that ran out of time and what has happened to it since' }) ciRun?: AttentionCiRunDto;
  @ApiPropertyOptional({ type: AttentionReleaseDto, description: 'work_unreleased: the release the work waits for' }) release?: AttentionReleaseDto;
  @ApiPropertyOptional({ type: AttentionEnvironmentDto, description: 'release_undeployed: the environment, without its address' }) environment?: AttentionEnvironmentDto;
  @ApiPropertyOptional({ description: 'job_leftover: the runner that reported the leftovers; this kind alone sets it' }) runnerId?: string;
  @ApiPropertyOptional({ type: AttentionLeftoverDto, description: 'job_leftover: the processes the finished job left behind' }) leftover?: AttentionLeftoverDto;
}

export class FleetDashboardDto implements DashboardView {
  @ApiProperty({ ...DATE, description: 'Server time every age is measured against' }) generatedAt: string;
  @ApiProperty({ type: DashboardCountsDto }) counts: DashboardCountsDto;
  @ApiProperty({ type: [DashboardRunnerDto] }) runners: DashboardRunnerDto[];
  @ApiProperty({ type: [DashboardActiveJobDto], description: 'Oldest first, at most 200' }) activeJobs: DashboardActiveJobDto[];
  @ApiProperty() activeTruncated: boolean;
  @ApiProperty({ type: [DashboardRecentJobDto], description: 'Finished in the last 24 h, newest first, at most 20' }) recentJobs: DashboardRecentJobDto[];
  @ApiProperty() recentTruncated: boolean;
  @ApiProperty({ type: [AttentionItemDto], description: 'Errors first, then oldest since' }) attention: AttentionItemDto[];
}
