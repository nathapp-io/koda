/**
 * Fleet S1 wire types for the web (hand-written: the web has no generated client).
 * Shapes follow docs/superpowers/plans/2026-10-01-fleet-s1-slice-4-overview.md.
 */

import type { FleetJobState } from '~/lib/project-event-stream'
import type { RunnerThreadBackends } from '~/lib/thread-types'

/** Page envelope of every fleet list (`toPageResult`). */
export interface FleetPage<T> {
  records: T[]
  total: number
  current: number
  size: number
  hasNext: boolean
  hasPrev: boolean
}

/** Runner and repo lists ask for one page of this size (plan D125). */
export const FLEET_LIST_SIZE = 100

export type FleetProtocol = 'acp' | 'native'

/** #207: nax's verdict on starting the resolved config's interaction plugin (`InteractionCheck`). */
export interface FleetInteractionCheck {
  ok: boolean
  plugin: string | null
  code?: string
}

export interface FleetProfileNeeds {
  protocol: FleetProtocol
  providers: string[]
  sandbox: boolean
  interaction?: FleetInteractionCheck
}

export interface FleetCredentialStored {
  kind: 'api-key' | 'oauth'
  expires?: string
  expired: boolean
}

export interface FleetCredential {
  providerId: string
  available: boolean
  stored: FleetCredentialStored | null
  exec?: 'served' | 'declined' | 'error'
  ambient: boolean
}

/** `RunnerCapabilities` from packages/fleet-protocol; on the wire it is an untyped object. */
export interface FleetCapabilities {
  nax: { version: string; protocols: FleetProtocol[] }
  sandbox: { available: boolean; probedAt: string; error?: string }
  profiles: Record<string, FleetProfileNeeds>
  credentials: FleetCredential[]
  tools: { git: boolean; gh: boolean; glab: boolean }
  executors: string[]
  interaction?: FleetInteractionCheck
}

/**
 * worktree-cleanup US-004/US-009: the disk totals a runner last reported in its sync housekeeping, as the admin
 * runner read answers them. The member-facing `FleetRunnerSummary` does not carry them.
 */
export interface FleetRunnerDiskUsage {
  /** Bytes the runner's thread worktrees and thread state use. */
  threadsBytes: number
  /** Bytes the runner's shared workspace clones use. */
  workspaceBytes: number
  /** ISO instant of the measurement. */
  measuredAt: string
}

export interface FleetRunner {
  id: string
  name: string
  os: string
  arch: string
  labels: string[]
  capacity: number
  capabilities: Record<string, unknown>
  daemonVersion: string
  protocolVersion: number
  enabled: boolean
  lastSeenAt: string
  createdAt: string
  bootId: string
  bootedAt: string | null
  online: boolean
  /**
   * worktree-cleanup US-009: the runner's last reported disk totals, or null before the runner has reported any.
   * Optional here so a payload or fixture written before the field still type-checks, and an absent measurement reads
   * as "not reported" (a dash) rather than zero.
   */
  diskUsage?: FleetRunnerDiskUsage | null
}

export interface FleetRunnerPatch {
  enabled?: boolean
  labels?: string[]
  capacity?: number
}

export interface FleetEnrollment {
  id: string
  labels: string[]
  expiresAt: string
  usedAt: string | null
  runnerId: string | null
  createdById: string
  createdAt: string
}

export interface FleetEnrollmentCreated extends FleetEnrollment {
  token: string
}

/** Project-member view of a runner (GET /projects/:slug/fleet/runners). */
export interface FleetRunnerSummary {
  id: string
  name: string
  os: string
  arch: string
  labels: string[]
  enabled: boolean
  online: boolean
  profiles: string[]
  /** Optional for older API responses. */
  profileDescriptions?: Record<string, string>
  threadBackends: RunnerThreadBackends
  /** Fleet S5b: the runner hosts PROJECT threads with no checkout. */
  projectThreads: boolean
  /** Fleet S5b 1d: the runner hosts WORKSPACE threads with no checkout. */
  workspaceThreads: boolean
}

export type FleetProvider = 'github' | 'gitlab'

/** The health of one stored GitLab token (`GitLabTokenSummaryDto`). */
export const GITLAB_TOKEN_STATUSES = ['ok', 'invalid', 'expiring'] as const
export type GitLabTokenStatus = (typeof GITLAB_TOKEN_STATUSES)[number]

export interface GitLabTokenSummary {
  username: string
  expiresAt: string | null
  status: GitLabTokenStatus
}

/**
 * The GitLab connection of a repo (`GitLabCredentialDto`): the numeric project id, the health of
 * its two tokens and the warnings the admin has to see. Null for a GitHub repo and for a GitLab
 * repo with no stored credentials.
 */
export interface FleetRepoGitlab {
  projectId: number
  readToken: GitLabTokenSummary
  writeToken: GitLabTokenSummary & { isBot: boolean }
  warnings: string[]
}

export interface FleetRuleOverrideSummary {
  sha256: string
  ruleFiles: number
  rulesMode: 'merge' | 'replace'
  contextMode: 'append' | 'replace' | null
  updatedAt: string
}

export interface FleetRuleOverride {
  rules: { path: string; content: string }[]
  rulesMode: 'merge' | 'replace'
  context: { content: string; mode: 'append' | 'replace' } | null
  sha256: string
  updatedAt: string
}

export interface FleetRuleOverrideBody {
  rules: { path: string; content: string }[]
  rulesMode: 'merge' | 'replace'
  context: { content: string; mode: 'append' | 'replace' } | null
}

export type FleetReviewTrigger = 'interval' | 'instant'

/** GET/PATCH /fleet/review-settings instance defaults and webhook availability. */
export interface FleetReviewSettings {
  trigger: FleetReviewTrigger
  intervalMinutes: number
  githubWebhookUrl: string | null
  githubWebhookConfigured: boolean
  webhookBaseUrl: string | null
}

/** A repo-relative spec path returned by the fleet spec-list endpoint. */
export interface SpecFileEntry {
  path: string
  feature: string | null
}

/** GET /projects/:slug/fleet/repos/:repoId/specs. */
export interface SpecFileList {
  ref: string
  files: SpecFileEntry[]
  truncated: boolean
}

export interface FleetRepo {
  id: string
  projectId: string
  /** R3-36: the owning project's label; null when the read did not include it. Optional for older fixtures. */
  project?: { slug: string; name: string } | null
  provider: FleetProvider
  owner: string
  name: string
  /** The forge host the repo lives on (gitlab.com default for a GitLab repo). */
  host: string
  defaultBranch: string
  githubInstallationId: string | null
  autoReview: boolean
  autoReviewProfiles: string[]
  autoReviewMaxCostUsd: string
  autoReviewEnabledById: string | null
  autoReviewEnabledByType: 'USER' | 'AGENT' | null
  autoReviewEnabledAt: string | null
  /** PR comment commands opt-in and the time it was enabled. */
  commentCommands: boolean
  commentCommandsEnabledAt: string | null
  /** Null follows the instance timing default; optional for older fixtures. */
  autoReviewTrigger?: FleetReviewTrigger | null
  autoReviewIntervalMinutes?: number | null
  autoReviewLastPolledAt?: string | null
  /** False on GitHub rows; optional for older fixtures. */
  gitlabWebhookSecretSet?: boolean
  fixTrustDetectedChecks: boolean
  /** FIX may push although the default branch is unprotected (audited override, default off). */
  fixAllowUnprotected: boolean
  /** Reviewed mission pull requests may be merged automatically; absent means off. */
  missionMerge?: boolean
  /** Failed GitHub Actions jobs are retried once after a timeout; absent means off. */
  ciRerun?: boolean
  /** Release-watch opt-in; absent means off on older API fixtures. */
  releaseWatch?: boolean
  /** Stable-release waiting threshold in days. */
  releaseWatchDays?: number
  ruleOverride: FleetRuleOverrideSummary | null
  /** Null for a GitHub repo and for a GitLab repo with no stored credentials. */
  gitlab: FleetRepoGitlab | null
  createdAt: string
}

export interface RepoImport {
  id: string
  fleetRepoId: string
  syncMode: 'off' | 'polling'
  pollingIntervalMs: number
  allowedAuthors: string[]
  lastSyncedAt: string | null
  lastSync: {
    startedAt: string
    completedAt: string | null
    issuesSynced: number
    issuesSkipped: number
    errorMessage: string | null
  } | null
}

export interface NewFleetRepo {
  projectSlug: string
  provider: FleetProvider
  owner: string
  name: string
  /** GitLab only: the host the repo lives on (gitlab.com when absent). */
  host?: string
  /** GitLab only: both tokens are required by the API and never returned. */
  readToken?: string
  writeToken?: string
  confirmBotAccount?: boolean
}

/** The body of PATCH /fleet/repos/:id/gitlab-credentials: only the supplied keys are sent. */
export interface FleetGitlabCredentialsBody {
  readToken?: string
  writeToken?: string
  confirmBotAccount?: boolean
}

/** US-002: the registered row a listed repo's identity already matches. */
export interface FleetRegisteredRepo {
  repoId: string
  projectSlug: string
  projectName: string
  /** The owning project is soft-deleted; the identity is still taken (no separate label). */
  projectDeleted: boolean
}

/** US-002: one repo a GitHub App installation grants the App. */
export interface FleetAvailableRepo {
  owner: string
  name: string
  private: boolean
  defaultBranch: string
  /** Null while the identity is free. */
  registered: FleetRegisteredRepo | null
}

/** US-002: one installation and the repos it grants. */
export interface FleetAvailableInstallation {
  /** A BigInt on the API; a decimal string on the wire. */
  installationId: string
  account: string
  accountType: 'User' | 'Organization'
  /** Failure isolated to this installation; null when its listing succeeded. */
  error: string | null
  repos: FleetAvailableRepo[]
}

/**
 * US-002/US-003: `GET /fleet/repos/available` — every repo the instance's GitHub App can reach, with
 * each one marked registered when a row already holds its identity. Hand-written like every other
 * fleet wire type: the web has no generated client.
 */
export interface FleetAvailableRepos {
  provider: 'github'
  /** Where the App is installed for an account that is not covered yet. */
  installUrl: string | null
  /** The forge page bound stopped the listing before it was complete. */
  truncated: boolean
  /** When the forge listing was read (ISO 8601); two answers inside the API cache share it. */
  fetchedAt: string
  accounts: FleetAvailableInstallation[]
}

export interface FleetRepoCheck {
  repoId: string
  reachable: boolean
  reason: string | null
  checkedAt: string
}

export type { FleetJobState }

export type MisfitReason =
  | 'disabled' | 'offline' | 'budget_paused' | 'labels' | 'executor' | 'protocol' | 'provider_missing'
  | 'provider_unavailable' | 'sandbox' | 'interaction' | 'tools' | 'approvals_relay' | 'busy_repo' | 'capacity'
  | 'config_jobs' | 'bot_review' | 'bot_fix' | 'bot_rulings' | 'agents_run' | 'builtin_explore' | 'missions' | 'job_variables' | 'trust_domain'

/** Fleet job kinds, including config jobs and PR reviews. */
export type FleetJobKind = 'RUN' | 'PLAN' | 'REVIEW' | 'FIX' | 'CONFIG_EDIT' | 'CONFIG_DRIFT' | 'AGENT' | 'THREAD' | 'PHASE'

export interface AgentJobInputDto {
  name: string
  task: string
  model?: string
  modelAliases?: Record<string, string>
  timeoutSec?: number
}

export type AgentJobDeniedAskDto =
  | { kind: 'approval'; tool: string; summary: string }
  | { kind: 'question'; text: string }

export interface AgentJobResultDto {
  status: 'completed' | 'failed' | 'cancelled' | 'timeout'
  model?: string
  output: string
  truncated: boolean
  deniedAsks: AgentJobDeniedAskDto[]
  deniedAsksTruncated: boolean
  /** USD, a four-place decimal string when priced. */
  costUsd?: string
}

/** S3 §1: what a config job was asked to do. */
export type ConfigEditModeDto = 'edit' | 'regenerate' | 'drift'

/** S3 §3: the runner's outcome; ok, no_changes and drift are COMPLETED, the rest FAILED (D471). */
export type ConfigJobOutcomeDto = 'ok' | 'no_changes' | 'drift' | 'conflict' | 'invalid' | 'push_failed' | 'pr_failed' | 'timeout'

export interface ConfigJobResultDto {
  outcome: ConfigJobOutcomeDto
  /** Conflict files, drifted files, or committed files (at most 50). */
  files?: string[]
  /** nax output tail, at most 8 KiB. */
  output?: string
}

/** S3 §4.3: on config jobs only; the edit contents are fetched separately (Reopen edits). */
export interface FleetJobConfigEditDto {
  mode: ConfigEditModeDto
  files: string[]
  prTitle: string | null
  result: ConfigJobResultDto | null
}

export interface FleetJobStoryDto {
  id: string
  title: string
  status: string
  attempts: number
  dependsOn: string[]
}

/** US-006: the workflow result of one RUN (US-004 wire shape), null when the job has none. */
export type FleetJobWorkflowOutcome = 'ready' | 'draft' | 'local-only'

export interface FleetJobWorkflowItemDto {
  id: string
  kind: string
  issue: string
  severity: string | null
  file: string | null
  line: number | null
  suggestion: string | null
}

export interface FleetPrRulingDto {
  id: string
  projectId: string
  repoId: string
  prNumber: number
  jobId: string
  itemId: string
  itemKind: string
  text: string
  disposition: 'fixed' | 'waived' | 'overridden' | 'confirmed' | 'verified'
  actorType: 'USER' | 'AGENT'
  actorId: string
  state: 'pending' | 'applied' | 'skipped' | 'replaced'
  skipReason: string | null
  appliedJobId: string | null
  commentId: string | null
  approvalRequestId: string | null
  createdAt: string
  updatedAt: string
}

export interface FleetJobWorkflowDto {
  runId: string
  outcome: FleetJobWorkflowOutcome
  workflowPassed: boolean
  reasons: string[]
  openItems: FleetJobWorkflowItemDto[]
}

/** S2b (j): nax post-run stage statuses (`postRun.<stage>.status`), each at most 32 printable ASCII; null when unknown. */
export interface FleetJobPostRunDto {
  acceptance?: string
  regression?: string
  finish?: string
  /** US-005 (D6): the workflow step of a workflow-mode RUN; absent on a pipeline-mode RUN. */
  workflowStep?: string
}

/** S1.5 §1.6: gated/escalate relay nax's bash asks to the approvals inbox; RUN jobs only. */
export type BashMode = 'raw' | 'gated' | 'escalate'

/** C9 §2.2: a ticket linked to a fleet job (detail, dispatch, cancel and requeue responses). */
export interface FleetJobTicketDto {
  ref: string
  title: string
  status: string
}

/** C9 §2.2: GET /projects/:slug/tickets/:ref/fleet-jobs, newest first, read live from the job (D460). */
export interface TicketFleetJobDto {
  id: string
  command: 'RUN' | 'PLAN'
  /** US-005: source repo for next-step dispatch links. */
  repoId: string
  /** US-005: originating thread, when the ticket job came from one. */
  threadId: string | null
  feature: string
  state: FleetJobState
  stateReason: string | null
  escalationReason: string | null
  resultBranch: string | null
  resultSha: string | null
  resultPrUrl: string | null
  /** USD across all attempts, a 4-place decimal string. */
  costUsd: string
  /** #849: the flow whose step the job is. Absent on an older API. */
  flowId?: string | null
  queuedAt: string
  finishedAt: string | null
}

export interface FleetJobDto {
  id: string
  projectId: string
  repoId: string
  ref: string
  command: FleetJobKind
  feature: string
  planFrom: string | null
  profiles: string[]
  maxCostUsd: string
  bashMode: BashMode
  /** S1.5 2a: seconds a bash ask waits; used only when bashMode is not raw. */
  approvalTimeoutSec: number
  /** S1.5 2a: pending bash approvals of this job. */
  pendingApprovals: number
  /**
   * US-005/US-007: when someone dismissed this job's failure from the attention list; null while the
   * failure still needs attention. Optional so a hand-built fixture written before the field reads
   * as "not dismissed" rather than as dismissed (`lib/fleet-jobs.ts` `isJobDismissed`).
   */
  attentionDismissedAt?: string | null
  /** US-007: the display name of whoever dismissed it; null when that principal cannot be named. */
  attentionDismissedByName?: string | null
  selectorLabels: string[]
  pinnedRunnerId: string | null
  runnerId: string | null
  leaseEpoch: number
  state: FleetJobState
  stateReason: string | null
  requestedById: string
  requesterName: string | null
  threadTitle: string | null
  threadId: string | null
  queuedAt: string
  assignedAt: string | null
  startedAt: string | null
  finishedAt: string | null
  cancelRequestedAt: string | null
  naxRunId: string | null
  naxLogRunId: string | null
  naxCostRunId: string | null
  progress: unknown
  currentStoryId: string | null
  currentPhase: string | null
  costSpentUsd: string
  lastHeartbeatAt: string | null
  finishResult: string | null
  escalationReason: string | null
  exitCode: number | null
  resultBranch: string | null
  resultSha: string | null
  resultPrUrl: string | null
  /** US-013: outcome reported by the FIX runner step; absent on older DTO fixtures. */
  fixOutcome?: 'pushed' | 'nothing' | null
  /** US-011: readiness result reported by a FIX runner; null when unavailable. */
  fixReady?: { markedReady: boolean; readyHeld?: string; replied?: number; resolved?: number } | null
  wipPush: string | null
  stories: FleetJobStoryDto[] | null
  storiesTruncated: boolean
  /** S2b (j) D433: null when unknown and on list pages. */
  postRun: FleetJobPostRunDto | null
  /** S1b 3a D205: the schedule that dispatched the job, and fires merged into it while it was QUEUED. */
  scheduleId: string | null
  coalescedCount: number
  /** C9 D460: linked tickets on single-job responses; null on list pages. Optional for hand-built fixtures (plan P8). */
  tickets?: FleetJobTicketDto[] | null
  ticketCount?: number
  /** S3 §4.3: present on config jobs (CONFIG_EDIT, CONFIG_DRIFT); absent or null otherwise. */
  configEdit?: FleetJobConfigEditDto | null
  /** US-011: AGENT task input and bounded result; null when not present. */
  agent?: AgentJobInputDto | null
  agentResult?: AgentJobResultDto | null
  /** US-006 (US-004 wire shape): the workflow result, null when the job has none. */
  workflow: FleetJobWorkflowDto | null
  ruleOverride?: { sha256: string; ruleFiles: number; rulesMode: 'merge' | 'replace'; contextMode: 'append' | 'replace' | null } | null
}

export interface FleetJobEventDto {
  id: string
  seq: number
  leaseEpoch: number
  runnerSeq: number | null
  /** `approval_request`: a bash ask the runner relayed (S1.5 2a); its payload carries the masked command. */
  type: 'state' | 'snapshot' | 'lifecycle' | 'log' | 'approval_request'
  payload: unknown
  createdAt: string
}

export interface PlacementMisfit {
  runnerId: string
  name: string
  reason: MisfitReason
}

export interface DispatchResultDto {
  job: FleetJobDto
  placement: { assigned: boolean; runnerId: string | null; misfits: PlacementMisfit[] }
}

/** POST /projects/:slug/fleet/jobs body; a raw job sends neither bash field (server default raw / 600 s). */
export interface DispatchBody {
  repoId: string
  command: 'RUN' | 'PLAN' | 'REVIEW' | 'FIX'
  feature?: string
  prNumber?: number
  maxCostUsd: number
  ref?: string
  planFrom?: string
  profiles?: string[]
  selectorLabels?: string[]
  pinnedRunnerId?: string
  bashMode?: BashMode
  approvalTimeoutSec?: number
  /** C9 §2.1: KEY-N refs, at most 20 (D450). */
  ticketRefs?: string[]
  /** C9 follow-up (#231): resend a RUN after confirming the ticket already has an open PR. */
  acknowledgeOpenPr?: boolean
}

/** S1b slice 2a wire types (apps/api/src/fleet/budgets/dto). Money is a decimal string. */
export const BUDGET_SCOPE_TYPES = ['global', 'project', 'repo', 'runner'] as const
export type BudgetScopeType = (typeof BUDGET_SCOPE_TYPES)[number]
export const BUDGET_WINDOW_KINDS = ['calendar_month_utc', 'lifetime'] as const
export type BudgetWindowKind = (typeof BUDGET_WINDOW_KINDS)[number]
export const BUDGET_RUNNING_JOBS = ['finish', 'cancel'] as const
export type BudgetRunningJobs = (typeof BUDGET_RUNNING_JOBS)[number]

export interface BudgetPolicyDto {
  id: string
  scopeType: BudgetScopeType
  scopeId: string | null
  projectId: string | null
  windowKind: BudgetWindowKind
  amountUsd: string
  warnPercent: number | null
  hardStop: boolean
  runningJobs: BudgetRunningJobs
  /** Effectively paused now (S1b section 2.3); the web never recomputes it. */
  paused: boolean
  pausedAt: string | null
  windowStart: string
  spentUsd: string
  warnReached: boolean
  updatedById: string
  createdAt: string
  updatedAt: string
}

export interface NewBudgetPolicyBody {
  scopeType: BudgetScopeType
  scopeId?: string
  windowKind: BudgetWindowKind
  amountUsd: number
  warnPercent: number | null
  hardStop: boolean
  runningJobs: BudgetRunningJobs
}

export interface BudgetPolicyPatchBody {
  amountUsd?: number
  warnPercent?: number | null
  hardStop?: boolean
  runningJobs?: BudgetRunningJobs
}

/** S1b slice 3a wire types (apps/api/src/fleet/schedules/dto). Money is a decimal string. */
export const SCHEDULE_DISABLED_REASONS = ['completed', 'finish_failed', 'no_progress', 'owner_lost_access', 'template_invalid', 'manual'] as const
export type ScheduleDisabledReason = (typeof SCHEDULE_DISABLED_REASONS)[number]

export interface ScheduleDto {
  id: string
  projectId: string
  /** May name a repo deleted since; the schedule is then disabled (template_invalid). */
  repoId: string
  name: string
  cron: string
  timezone: string
  feature: string
  ref: string
  profiles: string[]
  maxCostUsd: string
  selectorLabels: string[]
  pinnedRunnerId: string | null
  /** S1.5 2a: copied into every job the schedule dispatches. */
  bashMode: BashMode
  approvalTimeoutSec: number
  enabled: boolean
  /** Null while disabled. */
  nextFireAt: string | null
  lastFiredAt: string | null
  lastJobId: string | null
  lastPassedCount: number
  noProgressTicks: number
  noProgressLimit: number
  disabledReason: ScheduleDisabledReason | null
  totalCostUsd: string
  createdById: string
  updatedById: string
  createdAt: string
  updatedAt: string
}

export interface NewScheduleBody {
  name: string
  repoId: string
  feature: string
  cron: string
  timezone: string
  ref?: string
  profiles?: string[]
  maxCostUsd: number
  selectorLabels?: string[]
  pinnedRunnerId?: string
  noProgressLimit: number
  bashMode?: BashMode
  approvalTimeoutSec?: number
}

/** The repo and the feature are fixed after create (3a D203). */
export interface SchedulePatchBody {
  name: string
  cron: string
  timezone: string
  ref: string
  profiles: string[]
  maxCostUsd: number
  selectorLabels: string[]
  pinnedRunnerId: string | null
  noProgressLimit: number
  bashMode: BashMode
  /** Omitted for raw: the stored value is kept (D300). */
  approvalTimeoutSec?: number
}

/** S1.5 slice 1a wire types (apps/api/src/fleet/approvals/dto). Money inside payload/outcome is a decimal string. */
export const APPROVAL_TYPES = ['budget_override_required', 'nax_bash_escalate', 'assistant_action'] as const
export type ApprovalType = (typeof APPROVAL_TYPES)[number]
export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'cancelled'] as const
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number]
/** S5b 2a-D5: `approve` / `reject` are the two decisions of an `assistant_action` approval. */
export const APPROVAL_DECISIONS = ['allow', 'allow_for_job', 'deny', 'raise_budget_and_resume', 'keep_paused', 'approve', 'reject'] as const
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number]
export const APPROVAL_RESOLVED_BY = ['user', 'timeout', 'job_ended', 'superseded', 'manual_resume', 'window_reset', 'policy_deleted'] as const
export type ApprovalResolvedBy = (typeof APPROVAL_RESOLVED_BY)[number]
