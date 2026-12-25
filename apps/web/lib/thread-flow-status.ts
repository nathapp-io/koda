import type { FleetFlowDto, FleetFlowJobDto, FlowRetryBlock, FlowRetryFacts } from '~/lib/fleet-flows'
import { isLiveFlow, knownRetryBlock, openQuestions } from '~/lib/fleet-flows'

export type FlowStatusKind = 'running' | 'needs' | 'waiting_merge' | 'stopped' | 'done' | 'approval'

export function flowStatusShortKey(kind: FlowStatusKind): string {
  return `fleet.threads.flowStrip.short.${kind}`
}
export type FlowStage = 'SPEC_REVIEW' | 'PLAN' | 'RUN' | 'REVIEW'
export const FLOW_STAGES: readonly FlowStage[] = ['SPEC_REVIEW', 'PLAN', 'RUN', 'REVIEW']
export interface FlowStageView { stage: FlowStage; state: 'done' | 'current' | 'pending' | 'failed' | 'waiting' }
export interface ThreadFlowStatus {
  flowId: string
  repoId: string
  feature: string | null
  kind: FlowStatusKind
  approvalRequestId?: string | null
  stages: FlowStageView[]
  nextStage: FlowStage | null
  currentStep: string | null
  currentJobId: string | null
  stepStartedAt: string | null
  spentUsd: string
  costCapUsd: string
  stopReason: string | null
  stopDetail: string | null
  prNumber: number | null
  questionCount: number
  liveCount: number
  endedAt: string | null
  /** The failed job "Retry step" runs again, or what blocks it; both null when neither applies. */
  retryJobId: string | null
  retryBlocked: FlowRetryBlock | null
}

const FINISHED_FEATURE_STATES = new Set(['READY', 'MERGED', 'COMPLETED'])

export function flowStageOf(step: string | null): FlowStage | null {
  switch (step) {
    case 'SPEC_REVIEW': return 'SPEC_REVIEW'
    case 'PLAN':
    case 'PRD_REVIEW': return 'PLAN'
    case 'RUN': return 'RUN'
    case 'REVIEW':
    case 'RULE':
    case 'FIX': return 'REVIEW'
    default: return null
  }
}

function queuedAtMillis(job: FleetFlowJobDto): number {
  const parsed = Date.parse(job.queuedAt)
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

function newestJob(jobs: readonly FleetFlowJobDto[]): FleetFlowJobDto | undefined {
  return jobs.reduce<FleetFlowJobDto | undefined>((newest, candidate) =>
    newest === undefined || queuedAtMillis(candidate) > queuedAtMillis(newest) ? candidate : newest,
  undefined)
}

function createdAtMillis(flow: FleetFlowDto): number {
  const parsed = Date.parse(flow.createdAt)
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

function kindOf(state: string): FlowStatusKind {
  switch (state) {
    case 'WAITING_ANSWER': return 'needs'
    case 'WAITING_MERGE': return 'waiting_merge'
    case 'STOPPED': return 'stopped'
    case 'COMPLETED': return 'done'
    default: return 'running'
  }
}

export function threadFlowStatus(
  flows: readonly FleetFlowDto[], jobs: readonly FleetFlowJobDto[], retry: FlowRetryFacts = {},
): ThreadFlowStatus | null {
  if (flows.length === 0) return null

  const liveFlows = flows.filter(({ state }) => isLiveFlow(state))
  const candidates = liveFlows.length > 0 ? liveFlows : flows
  const selected = candidates.reduce((newest, candidate) =>
    createdAtMillis(candidate) > createdAtMillis(newest) ? candidate : newest,
  )

  const approvalRequestId = selected.approval?.approvalRequestId ?? null
  const kind = selected.state === 'PENDING' && typeof approvalRequestId === 'string' && approvalRequestId.length > 0
    ? 'approval'
    : kindOf(selected.state)
  const activeFeature = selected.features.find(({ state }) => !FINISHED_FEATURE_STATES.has(state))
    ?? selected.features[selected.features.length - 1]
  const currentStep = activeFeature?.currentStep ?? null
  const currentStage = flowStageOf(currentStep)
  const currentStageIndex = currentStage === null ? -1 : FLOW_STAGES.indexOf(currentStage)
  const stageState = (stageIndex: number): FlowStageView['state'] => {
    if (kind === 'approval') return 'pending'
    if (kind === 'done') return 'done'
    if (kind === 'waiting_merge') return stageIndex === FLOW_STAGES.indexOf('REVIEW') ? 'waiting' : 'done'
    if (currentStageIndex < 0 || stageIndex > currentStageIndex) return 'pending'
    if (stageIndex < currentStageIndex) return 'done'
    if (kind === 'needs') return 'waiting'
    if (kind === 'stopped') return 'failed'
    return 'current'
  }
  const matchingJobs = activeFeature === undefined ? [] : jobs.filter(({ feature, step }) =>
    feature === activeFeature.feature && step === currentStep,
  )
  const currentJob = newestJob(matchingJobs.filter(({ finishedAt }) => finishedAt === null)) ?? newestJob(matchingJobs)
  const nextStage = kind === 'done' || currentStageIndex < 0 ? null : FLOW_STAGES[currentStageIndex + 1] ?? null

  return {
    flowId: selected.id,
    repoId: selected.repoId,
    feature: activeFeature?.feature ?? null,
    kind,
    approvalRequestId,
    stages: FLOW_STAGES.map((stage, index) => ({ stage, state: stageState(index) })),
    nextStage,
    currentStep,
    currentJobId: currentJob?.id ?? null,
    stepStartedAt: currentJob?.queuedAt ?? null,
    spentUsd: selected.spentUsd,
    costCapUsd: selected.costCapUsd,
    stopReason: selected.stopReason,
    stopDetail: selected.stopDetail,
    prNumber: activeFeature?.prNumber ?? null,
    questionCount: activeFeature === undefined ? 0 : openQuestions(activeFeature).length,
    liveCount: liveFlows.length,
    endedAt: selected.endedAt,
    retryJobId: kind === 'stopped' ? retry.retryJobId ?? null : null,
    retryBlocked: kind === 'stopped' ? knownRetryBlock(retry.retryBlocked) : null,
  }
}

export function elapsedSeconds(startedAt: string | null, now: number): number | null {
  if (startedAt === null) return null
  const start = Date.parse(startedAt)
  if (!Number.isFinite(start) || !Number.isFinite(now)) return null
  return Math.max(0, Math.floor((now - start) / 1000))
}
