/**
 * Wire types of GET /fleet/dashboard and GET /projects/:slug/fleet/dashboard (S2b (c) spec §1.2, §2).
 * Hand-written (the web has no generated client); mirrors apps/api/src/fleet/dashboard/dto/fleet-dashboard.dto.ts.
 * D415: enum-like fields are `string` on the wire so a newer API value degrades to generic text; the known values
 * are the lists below, pinned against the locale files by tests/i18n/fleet-locale-parity.spec.ts.
 */

export const ATTENTION_KINDS = ['job_silent', 'job_waiting_approval', 'job_unplaceable', 'runner_unhealthy', 'secret_store_unavailable', 'ci_sync_failed', 'heartbeat_late', 'job_long', 'ci_timed_out', 'work_unreleased', 'release_undeployed', 'job_leftover'] as const
export const SECRET_STORE_STATES = ['locked', 'unreachable'] as const
export const SEVERITIES = ['error', 'warning'] as const
export const UNPLACEABLE_VERDICTS = [
  'never', 'budget_paused', 'runners_paused', 'waiting_capacity', 'no_fit', 'no_runners', 'fits_not_placed',
] as const
export const CONDITION_TYPES = ['offline', 'credential', 'interaction', 'stale_nax', 'configuration', 'unresponsive'] as const
export const CREDENTIAL_WHY = ['missing', 'unavailable', 'expired', 'expiring'] as const
/** US-013: what a stored CI run that ran out of time is doing now (`CI_RUN_ATTENTION_STATES` on the API). */
export const CI_RUN_ATTENTION_STATES = ['timed_out', 'rerunning', 'failed_again'] as const
/** US-012: states of a release-watch environment finding. */
export const UNDEPLOYED_STATES = ['behind', 'unread'] as const
export const TILE_IDS = ['runners', 'queued', 'running', 'attention'] as const

export type Severity = (typeof SEVERITIES)[number]
export const SUBJECT_TYPES = ['job', 'runner', 'secret_store', 'secret', 'ci_target', 'heartbeat', 'ci_run', 'repo', 'environment'] as const
export type SubjectType = (typeof SUBJECT_TYPES)[number]
export type TileId = (typeof TILE_IDS)[number]

export interface DashboardCounts {
  runnersOnline: number
  runnersTotal: number
  /** QUEUED jobs in scope (not capped). */
  queued: number
  /** ASSIGNED + RUNNING + UPLOADING jobs in scope (not capped). */
  running: number
  attention: number
}

export interface DashboardCredential {
  providerId: string
  /** nax's verdict (ignores OAuth access-token expiry). */
  available: boolean
  kind: 'api-key' | 'oauth' | null
  expiresAt: string | null
  expired: boolean
}

export interface DashboardRunner {
  id: string
  name: string
  os: string
  arch: string
  labels: string[]
  enabled: boolean
  online: boolean
  lastSeenAt: string
  capacity: number
  /** Runner-held jobs of every project. */
  activeJobs: number
  /** Global admin scope only; null in project scope or when capabilities are unreadable. */
  naxVersion: string | null
  /** Global admin scope only. */
  daemonVersion: string | null
  /** Global admin scope only; empty in project scope. */
  credentials: DashboardCredential[]
}

export interface DashboardActiveJob {
  id: string
  projectSlug: string
  /** "owner/name". */
  repo: string
  feature: string
  threadTitle: string | null
  command: string
  state: string
  runnerId: string | null
  runnerName: string | null
  currentStoryId: string | null
  currentPhase: string | null
  storiesDone: number | null
  storiesTotal: number | null
  /** Decimal as string. */
  costSpentUsd: string
  /** Decimal as string. */
  maxCostUsd: string
  queuedAt: string
  startedAt: string | null
  lastHeartbeatAt: string | null
  pendingApprovals: number
}

export interface DashboardRecentJob {
  id: string
  projectSlug: string
  repo: string
  feature: string
  threadTitle: string | null
  command: string
  state: string
  stateReason: string | null
  runnerName: string | null
  /** Decimal as string. */
  costSpentUsd: string
  startedAt: string | null
  finishedAt: string
  resultPrUrl: string | null
}

export interface AttentionReason {
  runnerName: string
  /** A placement MisfitReason (fleet.misfit.*). */
  reason: string
}

export interface RunnerCondition {
  type: string
  jobsHeld?: number
  ignoredCancels?: number
  providerId?: string
  why?: string
  version?: string
  latest?: string
  /** #207 interaction: absent profile means the base config. */
  plugin?: string
  code?: string
  profile?: string
}

/** US-008: the release a `work_unreleased` item waits for, and its comparison address. */
export interface ReleaseAttention {
  tag: string
  commits: number
  url: string
}

/** The environment carries no URL; state remains a string so newer API values can degrade safely. */
export interface EnvironmentAttention {
  state: string
  version: string | null
  tag: string | null
}

/**
 * US-013: the CI run of a `ci_timed_out` item. `url` comes from GitHub and is only ever followed
 * when it is https (`httpsUrl`); `state` says whether the run still sits at its first attempt, is
 * being rerun, or failed again; `blockedBy` says what stopped a rerun.
 */
export interface CiRunAttention {
  /** `owner/name` of the repository. */
  repo: string
  prNumber: number
  url: string
  /** The names of the jobs that hit their time limit. */
  jobs: string[]
  blockedBy: string | null
  state: string
}

/** Spec §2: one flat shape; fields after `since` belong to one kind each. */
export interface AttentionItem {
  /** `${kind}:${subjectId}`, stable across polls. */
  key: string
  kind: string
  severity: string
  /** `ci_target` is a copy whose secret is gone; `heartbeat` is a machine's scheduled ping; `ci_run` a CI run. */
  subjectType: SubjectType
  subjectId: string
  /** Job feature, runner name, secret store id, secret name, a left-over copy's name or a heartbeat's name. */
  subjectName: string
  /** null for runner, secret store, heartbeat and global secret items. */
  projectSlug: string | null
  since: string | null
  stage?: string
  silentSec?: number
  runningSec?: number
  runnerName?: string | null
  pending?: number
  oldestSec?: number
  verdict?: string
  reasons?: AttentionReason[]
  reasonsTotal?: number
  conditions?: RunnerCondition[]
  storeId?: string
  state?: string
  /** The levels bound to the store. */
  levels?: string[]
  /** ci_sync_failed: why the oldest failed copy failed, how many failed, and at most three of their repos. */
  failure?: string
  failedTargets?: number
  repos?: string[]
  /** heartbeat_late: why the heartbeat is reported — late (it stopped pinging) or failed (its last ping said so). */
  heartbeat?: string
  /** heartbeat_late: when it last pinged; null when it never did. */
  lastPingAt?: string | null
  /** US-013: ci_timed_out — the run that ran out of time and what has happened to it since. */
  ciRun?: CiRunAttention
  /** US-008: work_unreleased — the release the work waits for. */
  release?: ReleaseAttention
  /** US-008: release_undeployed — environment state without its address. */
  environment?: EnvironmentAttention
  /** US-017: job_leftover — marked processes left by a finished job. */
  leftover?: { processes: number; programs: string[] }
}

export interface FleetDashboard {
  /** Server time every age is measured against. */
  generatedAt: string
  counts: DashboardCounts
  runners: DashboardRunner[]
  /** Oldest first, at most 200. */
  activeJobs: DashboardActiveJob[]
  activeTruncated: boolean
  /** Finished in the last 24 h, newest first, at most 20. */
  recentJobs: DashboardRecentJob[]
  recentTruncated: boolean
  /** Errors first, then oldest since. */
  attention: AttentionItem[]
}

/** Spec §1.1: the admin route sees every project; the project route one project. */
export type DashboardScope = { kind: 'global' } | { kind: 'project'; slug: string }
export type ScopeKind = DashboardScope['kind']
