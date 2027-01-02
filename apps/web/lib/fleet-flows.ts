import type { ApprovalRequestSummary } from '~/lib/approval-requests'

/** Fleet flow DTOs are hand-written mirrors of the API wire contracts. */
export interface FleetFlowCreatorDto {
  type: 'USER' | 'AGENT'
  id: string
}

export interface FleetFlowRolesDto {
  reviewer: string
  supervisor: string
}

export interface FleetFlowApprovalDto {
  /** `BUNDLE` is thread-spec-panel-flow US-006: one approval started the flows of several repositories. */
  mode: 'REQUEST' | 'PRE_APPROVED' | 'BUNDLE'
  approverId: string | null
  approvedAt: string | null
  approvalRequestId: string | null
}

export interface FleetFlowQuestionDto {
  id: string
  question: string
}

export interface FleetFlowAnswerDto {
  id: string
  answer: string
}

export interface FleetFlowFeatureDto {
  feature: string
  specPath: string
  branch: string | null
  dependsOn: string[]
  state: string
  currentStep: string | null
  prNumber: number | null
  questionsJobId: string | null
  questions: FleetFlowQuestionDto[] | null
  answers: FleetFlowAnswerDto[] | null
  answeredAt: string | null
  /** mock-flow-checks: the mock files committed for this feature when the flow was created. Absent on an older API. */
  mockPaths?: string[]
  /** mock-flow-checks: committed mocks the spec names that the PRD no longer does. Absent on an older API. */
  mockRefsMissing?: string[]
  /** #849: the tickets the feature delivers. Absent on an older API. */
  tickets?: Array<{ ref: string; title: string; status: string }>
}

export interface FleetFlowDto {
  id: string
  projectId: string
  repoId: string
  threadId: string | null
  entry: 'THREAD' | 'NAX'
  createdBy: FleetFlowCreatorDto
  branch: string
  specSha: string
  pinnedRunnerId: string | null
  roles: FleetFlowRolesDto
  costCapUsd: string
  spentUsd: string
  state: string
  approval: FleetFlowApprovalDto | null
  /** mock-flow-checks: the flow started for a UI-changing or undeclared spec with no committed mock. */
  uiMockGap?: string | null
  /** mock-flow-checks: the caller acknowledged that notice at start. */
  uiMockGapAcked?: boolean
  stopReason: string | null
  stopDetail: string | null
  endedAt: string | null
  createdAt: string
  features: FleetFlowFeatureDto[]
  url: string
}

export interface FleetFlowPage {
  records: FleetFlowDto[]
  total: number
  current: number
  size: number
  hasNext: boolean
  hasPrev: boolean
}

export interface FlowRepo {
  provider: string
  owner: string
  name: string
}

export interface FleetFlowJobDto {
  id: string
  feature: string | null
  step: string | null
  command: string
  state: string
  costUsd: string
  queuedAt: string
  finishedAt: string | null
}

/** Why a flow that stopped on a failed step offers no retry. */
export type FlowRetryBlock = 'several_features' | 'job_gone'

/** flow-retry-step: what a stopped flow says about running its failed step again. Absent on an older API. */
export interface FlowRetryFacts {
  /** The failed job a retry runs again. */
  retryJobId?: string | null
  retryBlocked?: string | null
}

/** The reason, when this page knows it: a newer API may send one it has no words for. */
export function knownRetryBlock(value: string | null | undefined): FlowRetryBlock | null {
  return value === 'several_features' || value === 'job_gone' ? value : null
}

export interface FleetFlowOverviewDto extends FlowRetryFacts {
  repo: FlowRepo | null
  ticketRef: string | null
  jobs: FleetFlowJobDto[]
  truncated: boolean
  unknownCostCount: number
}

export const LIVE_FLOW_STATES: readonly string[] = [
  'PENDING', 'APPROVED', 'RUNNING', 'WAITING_MERGE', 'WAITING_ANSWER',
]

export function isLiveFlow(state: string): boolean {
  return LIVE_FLOW_STATES.includes(state)
}

export function flowTitle(flow: { features: readonly { feature: string }[] }): string | null {
  return flow.features.length ? flow.features.map(({ feature }) => feature).join(', ') : null
}

const FLOW_STATE_KEYS: Readonly<Record<string, string>> = {
  PENDING: 'fleet.flows.state.PENDING',
  APPROVED: 'fleet.flows.state.APPROVED',
  RUNNING: 'fleet.flows.state.RUNNING',
  WAITING_MERGE: 'fleet.flows.state.WAITING_MERGE',
  WAITING_ANSWER: 'fleet.flows.state.WAITING_ANSWER',
  COMPLETED: 'fleet.flows.state.COMPLETED',
  STOPPED: 'fleet.flows.state.STOPPED',
}

/** Status-dot token for a flow state chip (R3-28); unknown states get the neutral dot. */
const FLOW_STATE_DOT: Readonly<Record<string, string>> = {
  PENDING: 'bg-status-todo',
  APPROVED: 'bg-status-todo',
  RUNNING: 'bg-status-active',
  WAITING_MERGE: 'bg-status-review',
  WAITING_ANSWER: 'bg-status-review',
  COMPLETED: 'bg-status-done',
}

export function flowStateDotClass(state: string): string {
  return FLOW_STATE_DOT[state] ?? 'bg-muted-foreground'
}

const FEATURE_STATE_KEYS: Readonly<Record<string, string>> = {
  PENDING: 'fleet.flows.featureState.PENDING',
  RUNNING: 'fleet.flows.featureState.RUNNING',
  WAITING_ANSWER: 'fleet.flows.featureState.WAITING_ANSWER',
  READY: 'fleet.flows.featureState.READY',
  MERGED: 'fleet.flows.featureState.MERGED',
  COMPLETED: 'fleet.flows.featureState.COMPLETED',
  STOPPED: 'fleet.flows.featureState.STOPPED',
}

const FLOW_STEP_KEYS: Readonly<Record<string, string>> = {
  SPEC_REVIEW: 'fleet.flows.step.SPEC_REVIEW',
  PLAN: 'fleet.flows.step.PLAN',
  PRD_REVIEW: 'fleet.flows.step.PRD_REVIEW',
  RUN: 'fleet.flows.step.RUN',
  REVIEW: 'fleet.flows.step.REVIEW',
  RULE: 'fleet.flows.step.RULE',
  FIX: 'fleet.flows.step.FIX',
}

const mappedKey = (map: Readonly<Record<string, string>>, value: string | null): string | null =>
  value === null || !Object.hasOwn(map, value) ? null : map[value]

export const flowStateKey = (state: string): string | null => mappedKey(FLOW_STATE_KEYS, state)
export const featureStateKey = (state: string): string | null => mappedKey(FEATURE_STATE_KEYS, state)
export const flowStepKey = (step: string | null): string | null => mappedKey(FLOW_STEP_KEYS, step)

export function featureBranch(flow: FleetFlowDto, feature: FleetFlowFeatureDto): string {
  return feature.branch ?? flow.branch
}

export function prUrl(repo: FlowRepo | null, prNumber: number | null): string | null {
  if (repo === null || repo.provider !== 'github' || prNumber === null) return null
  return `https://github.com/${repo.owner}/${repo.name}/pull/${prNumber}`
}

export function jobsByFeature(
  jobs: FleetFlowJobDto[],
  features: FleetFlowFeatureDto[],
): { byFeature: Map<string, FleetFlowJobDto[]>; flowJobs: FleetFlowJobDto[] } {
  const byFeature = new Map<string, FleetFlowJobDto[]>()
  for (const feature of features) {
    if (!byFeature.has(feature.feature)) byFeature.set(feature.feature, [])
  }

  const flowJobs: FleetFlowJobDto[] = []
  for (const job of jobs) {
    if (job.feature === null) {
      flowJobs.push(job)
      continue
    }
    const featureJobs = byFeature.get(job.feature)
    if (featureJobs !== undefined) featureJobs.push(job)
  }
  return { byFeature, flowJobs }
}

export function openQuestions(feature: FleetFlowFeatureDto): FleetFlowQuestionDto[] {
  return feature.answeredAt === null ? feature.questions ?? [] : []
}

export function isPendingFlowAnswer(data: unknown): data is ApprovalRequestSummary {
  return typeof data === 'object' && data !== null && 'permissionKey' in data
}
