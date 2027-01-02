import type { FleetJobKind, FleetJobState } from '../../common/enums';
import type { SecretLevel } from '../../config/secret-stores.config';
import type { CiSyncFailure } from '../ci-sync/ci-target.domain';
import type { AgentJobInput } from '../common/agent-jobs';
import type { BashMode, RunnerCapabilities } from '../common/protocol';
import type { ChatThreadKind, ThreadAction, ThreadBackend, ThreadMode } from '../common/thread-jobs';
import type { FleetJobPrRulings, FleetJobStory } from '../jobs/domain/fleet-job.domain';
import type { MisfitReason } from '../jobs/placement-rules';
import type { UnplaceableVerdict } from '../jobs/unplaceable-verdict';
import type { UndeployedState } from '../release-watch/release-watch.domain';

/** US-002 (#425): the verdicts live with the judgement that names them; the dashboard types re-export them. */
export { UNPLACEABLE_VERDICTS } from '../jobs/unplaceable-verdict';
export type { UnplaceableVerdict } from '../jobs/unplaceable-verdict';

/** S2b (c) spec §1.1. */
export type DashboardScope = { kind: 'global' } | { kind: 'project'; projectId: string };

/** Spec §2 thresholds, all in seconds (from IFleetConfig). */
export interface AttentionThresholds {
  runnerOfflineSec: number;
  jobSilentSec: number;
  jobSilentErrorSec: number;
  jobStartSec: number;
  jobQueuedWarnSec: number;
  /** US-001: how long an AGENT, PLAN, REVIEW or FIX job runs before `job_long` reports it. */
  jobLongSec: number;
  /** US-002: how long a cancel may sit unanswered on a held job before the runner is `unresponsive`. */
  runnerCancelSec: number;
  /** S3 §4.4 (D473): OAuth expiry window (days) for the `expiring` credential condition. */
  credentialExpiryWarnDays: number;
}

/** Spec §1.2 caps and windows. */
export const DASHBOARD_LIMITS = {
  activeJobs: 200,
  recentJobs: 20,
  recentWindowMs: 24 * 60 * 60 * 1000,
  reasonsShown: 20,
} as const;

/** A runner as the dashboard reads it; `capabilities` is null when the stored blob does not parse (spec §1.4). */
export interface DashboardRunnerRow {
  id: string;
  name: string;
  os: string;
  arch: string;
  labels: string[];
  enabled: boolean;
  lastSeenAt: Date;
  capacity: number;
  daemonVersion: string;
  capabilities: RunnerCapabilities | null;
  /** US-002 (#425): placement refuses a THREAD job on a runner below protocol 4. */
  protocolVersion: number;
  /** US-002 (#425): how many thread sessions this runner hosts at once. */
  threadCapacity: number;
}

/**
 * #746: a queued turn as the dry-run judges it. `PlacementThread` leaves `images` and `worktreeCount` optional, so they
 * are required here: a read that forgets one fails to compile instead of hiding `thread_images` or `thread_worktrees`.
 */
export interface DashboardThreadTurn {
  backend: ThreadBackend;
  action: ThreadAction;
  kind: ChatThreadKind;
  mode: ThreadMode;
  /** Some message of the batch this turn starts with carries an image. */
  images: boolean;
  /** Worktrees the thread still holds; a removed one is history. */
  worktreeCount: number;
}

/** An active (or dry-run QUEUED) job with what the rules and the DTO need. */
export interface DashboardJobRow {
  id: string;
  projectId: string;
  projectSlug: string;
  projectDeleted: boolean;
  repoId: string;
  repoOwner: string;
  repoName: string;
  provider: 'github' | 'gitlab';
  feature: string;
  threadTitle: string | null;
  command: FleetJobKind;
  state: FleetJobState;
  runnerId: string | null;
  currentStoryId: string | null;
  currentPhase: string | null;
  stories: FleetJobStory[] | null;
  storiesTruncated: boolean;
  /** Decimal as string. */
  costSpentUsd: string;
  /** Decimal as string. */
  maxCostUsd: string;
  queuedAt: Date;
  assignedAt: Date | null;
  startedAt: Date | null;
  lastHeartbeatAt: Date | null;
  profiles: string[];
  selectorLabels: string[];
  pinnedRunnerId: string | null;
  bashMode: BashMode;
  /**
   * US-002 (#425): a THREAD job's turn — the facts placement judges it by. Absent for every other command, and for a
   * THREAD row with no turn (a broken row placement skips too).
   */
  threadTurn?: DashboardThreadTurn;
}

/**
 * #745: a QUEUED job as the dry-run judges it. Placement reads these as optional fields, so they are required here:
 * a read that forgets one fails to compile instead of hiding the misfit it decides (`builtin_explore`, `bot_rulings`).
 */
export interface DashboardQueuedJobRow extends DashboardJobRow {
  agentInput: AgentJobInput | null;
  flowId: string | null;
  flowStep: string | null;
  prRulings: FleetJobPrRulings | null;
}

/** A terminal job finished inside the recent window (spec §1.2). */
export interface DashboardRecentRow {
  id: string;
  projectSlug: string;
  repoOwner: string;
  repoName: string;
  feature: string;
  threadTitle: string | null;
  command: FleetJobKind;
  state: FleetJobState;
  stateReason: string | null;
  runnerName: string | null;
  /** Decimal as string. */
  costSpentUsd: string;
  startedAt: Date | null;
  finishedAt: Date;
  resultPrUrl: string | null;
}

export interface PendingSummary {
  jobId: string;
  count: number;
  oldestRequestedAt: Date;
}

/** US-002: a held job whose cancel the runner has not answered by the cutoff, oldest request first. */
export interface IgnoredCancel {
  jobId: string;
  runnerId: string;
  cancelRequestedAt: Date;
}

/** US-002: what the runner-health rule reads per runner id: how many cancels it ignored and the oldest one. */
export type IgnoredCancelSummary = ReadonlyMap<string, { count: number; oldest: Date }>;

export const ATTENTION_KINDS = [
  'job_silent', 'job_waiting_approval', 'job_unplaceable', 'runner_unhealthy', 'secret_store_unavailable', 'ci_sync_failed',
  'heartbeat_late', 'job_long', 'ci_timed_out', 'work_unreleased', 'release_undeployed', 'job_leftover',
] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];
export const SUBJECT_TYPES = ['job', 'runner', 'secret_store', 'secret', 'ci_target', 'heartbeat', 'ci_run', 'repo', 'environment'] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];
export const SECRET_STORE_STATES = ['locked', 'unreachable'] as const;
export type SecretStoreState = (typeof SECRET_STORE_STATES)[number];
export const SEVERITIES = ['error', 'warning'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const CONDITION_TYPES = ['offline', 'unresponsive', 'credential', 'interaction', 'stale_nax', 'configuration'] as const;
export type ConditionType = (typeof CONDITION_TYPES)[number];
export const CREDENTIAL_WHY = ['missing', 'unavailable', 'expired', 'expiring'] as const;
export type CredentialWhy = (typeof CREDENTIAL_WHY)[number];
/** Every MisfitReason, for the DTO enum (same list as PlacementMisfitDto). */
export const MISFIT_REASONS: readonly MisfitReason[] = [
  'disabled', 'offline', 'budget_paused', 'labels', 'executor', 'protocol', 'provider_missing', 'provider_unavailable', 'sandbox',
  'interaction', 'tools', 'approvals_relay', 'busy_repo', 'capacity', 'trust_domain', 'thread_capacity', 'thread_backend', 'thread_modes', 'thread_worktrees', 'threads_disabled', 'thread_images', 'thread_write',
  'project_threads', 'workspace_threads', 'bot_review', 'bot_fix', 'bot_rulings', 'agents_run', 'builtin_explore',
  'job_variables', 'missions',
];

export interface AttentionReason {
  runnerName: string;
  reason: MisfitReason;
}

export interface RunnerCondition {
  type: ConditionType;
  jobsHeld?: number;
  /** US-002: unresponsive — how many cancels the runner has not answered. */
  ignoredCancels?: number;
  providerId?: string;
  why?: CredentialWhy;
  version?: string;
  latest?: string;
  /** #207 interaction: the plugin nax could not start. */
  plugin?: string;
  /** #207 interaction: nax's error code. */
  code?: string;
  /** #207 interaction: the profile; absent means the base config. */
  profile?: string;
}

/** US-006: what a timed-out CI run is doing now — still at its first attempt, being rerun, or failed again. */
export const CI_RUN_ATTENTION_STATES = ['timed_out', 'rerunning', 'failed_again'] as const;
export type CiRunAttentionState = (typeof CI_RUN_ATTENTION_STATES)[number];

/** US-006: the CI run of a `ci_timed_out` item, for the page, the CLI and the operator's actions. */
export interface CiRunAttention {
  /** `owner/name` of the repository. */
  repo: string;
  prNumber: number;
  url: string;
  /** The names of the jobs that hit their time limit. */
  jobs: string[];
  blockedBy: 'failure' | 'cancelled' | null;
  state: CiRunAttentionState;
}

/** US-008: the release a `work_unreleased` item waits for, and where it stands against the branch. */
export interface ReleaseAttention {
  tag: string;
  /** Commits the release does not carry. */
  commits: number;
  /** The comparison of the tag with the repository's default branch. */
  url: string;
}

/** US-008: the environment of a `release_undeployed` item. Its address is in no item. */
export interface EnvironmentAttention {
  state: UndeployedState;
  version: string | null;
  tag: string | null;
}

/**
 * operator-leftovers US-010: one finished job whose leftover processes a runner reported, as `findLeftovers`
 * answers it: the runner (named), the job with its feature and project, the count and the programs.
 */
export interface JobLeftover {
  runnerId: string;
  runnerName: string;
  jobId: string;
  feature: string;
  projectId: string;
  projectSlug: string;
  processes: number;
  programs: string[];
  finishedAt: Date;
}

/** Spec §2: one flat shape; the per-kind fields are optional. No prose (repo i18n rule). */
export interface AttentionItem {
  key: string;
  kind: AttentionKind;
  severity: Severity;
  subjectType: SubjectType;
  subjectId: string;
  subjectName: string;
  projectSlug: string | null;
  since: string | null;
  stage?: 'starting' | 'running';
  silentSec?: number;
  /** US-001: job_long — how long the job has been running (from `startedAt`). */
  runningSec?: number;
  runnerName?: string | null;
  pending?: number;
  oldestSec?: number;
  verdict?: UnplaceableVerdict;
  reasons?: AttentionReason[];
  reasonsTotal?: number;
  conditions?: RunnerCondition[];
  storeId?: string;
  state?: SecretStoreState;
  levels?: SecretLevel[];
  failure?: CiSyncFailure;
  failedTargets?: number;
  repos?: string[];
  /** US-004: heartbeat_late — why the heartbeat is reported, and when it last pinged (never, when null). */
  heartbeat?: 'late' | 'failed';
  lastPingAt?: string | null;
  /** US-006: ci_timed_out — the run that ran out of time and what has happened to it since. */
  ciRun?: CiRunAttention;
  /** US-008: work_unreleased — the release the work waits for. */
  release?: ReleaseAttention;
  /** US-008: release_undeployed — the environment, without its address. */
  environment?: EnvironmentAttention;
  /** operator-leftovers US-010: job_leftover — the runner that reported the leftovers; this kind alone sets it. */
  runnerId?: string;
  /** operator-leftovers US-010: job_leftover — how many processes the job left behind and their programs. */
  leftover?: { processes: number; programs: string[] };
}

/** Whole seconds from `at` to `now`, never negative. */
export const secondsSince = (now: Date, at: Date): number => Math.max(0, Math.floor((now.getTime() - at.getTime()) / 1000));
