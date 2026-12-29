import { humanizeCode } from '~/lib/humanize-code'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'

/**
 * Fleet mission DTOs are hand-written mirrors of the API wire contracts
 * (`apps/api/src/fleet/missions/dto/mission.dto.ts`). Missions are started by the CLI; the web reads
 * them and steers them, so the shapes here are read-mostly.
 */

/** `MissionState` on the wire. A newer API may send one this build has no words for. */
export type MissionState = 'PENDING' | 'RUNNING' | 'PAUSED' | 'STOPPED' | 'COMPLETED'

export interface MissionCreatorDto {
  type: 'USER' | 'AGENT'
  id: string
}

/** `MissionPhaseDto`: one attempt of one phase of the plan. */
export interface MissionPhaseDto {
  id: string
  number: number
  attempt: number
  jobId: string | null
  outcome: 'green' | 'red' | 'protected_paths' | 'failed' | null
  status: 'done' | 'blocked' | 'plan_complete' | null
  summary: string | null
  unverified: string[]
  progressed: boolean
  headSha: string | null
}

/** `MissionItemDto`: a question or a needs-a-person item of a phase. */
export interface MissionItemDto {
  id: string
  phaseId: string
  kind: 'question' | 'needs_person'
  text: string
  answer: string | null
  answeredById: string | null
  deliveredPhase: number | null
}

/** `GateChange` on a checkpoint: something that can weaken a check. */
export interface MissionGateChangeDto {
  id: string
  kind: string
  path: string | null
}

/** `CheckpointFinding`: one finding of the review or of koda's own checks. */
export interface MissionCheckpointFindingDto {
  severity: 'blocker' | 'major' | 'minor'
  source: 'review' | 'ruling' | 'ci' | 'protected'
  text: string
}

/** `MissionCheckpointDto`: one reviewed commit of the mission. */
export interface MissionCheckpointDto {
  id: string
  number: number
  phaseNumber: number
  headSha: string | null
  baseSha: string | null
  prNumber: number | null
  prUrl: string | null
  changes: MissionGateChangeDto[]
  violations: string[]
  reviewAttempt: number
  reviewJobId: string | null
  reviewed: boolean
  findings: MissionCheckpointFindingDto[]
  ciState: 'green' | 'red' | 'none' | null
  preparedAt: string | null
  outcome: 'clean' | 'findings' | 'failed' | null
  detail: string | null
  mergeOutcome: 'merged' | 'blocked' | null
  mergeSha: string | null
  createdAt: string
  finishedAt: string | null
}

/** `MissionDto`: the answer of create, pause, resume and stop. */
export interface MissionDto {
  id: string
  projectId: string
  repoId: string
  name: string
  branch: string
  planPath: string
  planThreadId?: string | null
  planThreadVersion?: number | null
  model: string
  /** Null for a mission created before checkpoints. */
  reviewModel: string | null
  mergeAllowed: boolean
  costCapUsd: string
  spentUsd: string
  maxPhases: number
  minutesPerPhase: number
  protectedPaths: string[]
  state: string
  stopReason: string | null
  stopDetail: string | null
  createdBy: MissionCreatorDto
  approvalRequestId: string | null
}

/** The three facts only the reads carry (US-004): when it was created, its repo and its open items. */
export interface MissionListItemDto extends MissionDto {
  createdAt: string
  /** `owner/name` of the mission's own repository. */
  repository: string
  /** Items without an answer; 0 for a mission that is `STOPPED` or `COMPLETED`. */
  openItems: number
}

export interface MissionLimitsDto {
  costCapUsd: string
  maxPhases: number
  model: string
  reviewModel: string | null
}

export interface MissionChangeDto {
  id: string
  before: MissionLimitsDto
  after: MissionLimitsDto
  askedBy: MissionCreatorDto
  approvalRequestId: string | null
  approvedById: string | null
  outcome: 'applied' | 'superseded' | 'terms_changed' | 'mission_ended' | 'floor_passed' | 'not_approved' | null
  createdAt: string
  settledAt: string | null
}

export interface MissionLimitsResult { mission: MissionDto; change: MissionChangeDto }

export interface MissionDetailDto extends MissionListItemDto {
  limitReached?: 'budget' | 'max_phases' | null
  changes?: MissionChangeDto[]
  phases: MissionPhaseDto[]
  items: MissionItemDto[]
  checkpoints: MissionCheckpointDto[]
}

export interface MissionPage {
  records: MissionListItemDto[]
  total: number
  current: number
  size: number
  hasNext: boolean
  hasPrev: boolean
}

/** The states a mission is still moving in: what the engine advances and what a page polls. */
export const LIVE_MISSION_STATES: readonly string[] = ['PENDING', 'RUNNING', 'PAUSED']

export function isLiveMission(state: string): boolean {
  return LIVE_MISSION_STATES.includes(state)
}

const MISSION_STATE_KEYS: Readonly<Record<string, string>> = {
  PENDING: 'fleet.missions.state.PENDING',
  RUNNING: 'fleet.missions.state.RUNNING',
  PAUSED: 'fleet.missions.state.PAUSED',
  STOPPED: 'fleet.missions.state.STOPPED',
  COMPLETED: 'fleet.missions.state.COMPLETED',
}

/** Status-dot token for a mission state chip; a stopped or unknown state gets the neutral dot. */
const MISSION_STATE_DOT: Readonly<Record<string, string>> = {
  PENDING: 'bg-status-todo',
  RUNNING: 'bg-status-active',
  PAUSED: 'bg-status-review',
  COMPLETED: 'bg-status-done',
}

export function missionStateDotClass(state: string): string {
  return MISSION_STATE_DOT[state] ?? 'bg-muted-foreground'
}

/** Status-dot token for how a phase or a checkpoint ended; one still in progress is active. */
const MISSION_OUTCOME_DOT: Readonly<Record<string, string>> = {
  green: 'bg-status-done',
  clean: 'bg-status-done',
  findings: 'bg-status-review',
  red: 'bg-status-rejected',
  protected_paths: 'bg-status-rejected',
  failed: 'bg-status-rejected',
}

export function missionOutcomeDotClass(outcome: string | null): string {
  return outcome === null ? 'bg-status-active' : MISSION_OUTCOME_DOT[outcome] ?? 'bg-muted-foreground'
}

/** The words of an API code under `prefix`; a code this build has no words for is shown in readable form. */
export function missionCodeLabel(i18n: { t: (key: string) => string; te: (key: string) => boolean }, prefix: string, code: string): string {
  const key = `${prefix}.${code}`
  return i18n.te(key) ? i18n.t(key) : humanizeCode(code)
}

/** The look of the buttons of the mission page, tall enough to touch on a phone. */
export const MISSION_BUTTON_CLASS = 'inline-flex min-h-11 items-center rounded-md border border-border bg-card px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0'

/** `fleet.missions.state.<STATE>`, or null when this build has no words for that state. */
export function missionStateKey(state: string): string | null {
  return Object.hasOwn(MISSION_STATE_KEYS, state) ? MISSION_STATE_KEYS[state] ?? null : null
}

/**
 * Is this the approval request a gated write answered with, rather than that write's result? Same
 * shape check as `isPendingFlowAnswer`: the summary carries the operation's `permissionKey`, which
 * no mission DTO has.
 */
export function isPendingMissionWrite(data: unknown): data is ApprovalRequestSummary {
  return typeof data === 'object' && data !== null && 'permissionKey' in data
}

/** The `useHeldRequests` key of one steering action of one mission: `fleet.mission.<verb>:<id>`. */
export function missionSteerHoldKey(missionId: string, verb: 'pause' | 'resume' | 'stop'): string {
  return `fleet.mission.${verb}:${missionId}`
}

/** The `useHeldRequests` key of one item's answer: it blocks that item's form only. */
export function missionAnswerHoldKey(missionId: string, itemId: string): string {
  return `fleet.mission.answer:${missionId}:${itemId}`
}
