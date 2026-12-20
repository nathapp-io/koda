import type { FleetFlowDto, FleetFlowJobDto } from '~/lib/fleet-flows'
import { isLiveFlow } from '~/lib/fleet-flows'

export type FlowStatusKind = 'running' | 'needs' | 'waiting_merge' | 'stopped' | 'done'
export type FlowStage = 'SPEC_REVIEW' | 'PLAN' | 'RUN' | 'REVIEW'
export const FLOW_STAGES: readonly FlowStage[] = ['SPEC_REVIEW', 'PLAN', 'RUN', 'REVIEW']
export interface FlowStageView { stage: FlowStage; state: 'done' | 'current' | 'pending' | 'failed' | 'waiting' }
export interface ThreadFlowStatus {
  flowId: string
  repoId: string
  feature: string | null
  kind: FlowStatusKind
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

export function threadFlowStatus(flows: readonly FleetFlowDto[], _jobs: readonly FleetFlowJobDto[]): ThreadFlowStatus | null {
  if (flows.length === 0) return null

  const liveFlows = flows.filter(({ state }) => isLiveFlow(state))
  const candidates = liveFlows.length > 0 ? liveFlows : flows
  const selected = candidates.reduce((newest, candidate) =>
    createdAtMillis(candidate) > createdAtMillis(newest) ? candidate : newest,
  )

  return {
    flowId: selected.id,
    repoId: selected.repoId,
    feature: null,
    kind: kindOf(selected.state),
    stages: FLOW_STAGES.map((stage) => ({ stage, state: 'pending' })),
    nextStage: null,
    currentStep: null,
    currentJobId: null,
    stepStartedAt: null,
    spentUsd: selected.spentUsd,
    costCapUsd: selected.costCapUsd,
    stopReason: selected.stopReason,
    stopDetail: selected.stopDetail,
    prNumber: null,
    questionCount: 0,
    liveCount: liveFlows.length,
  }
}

export function elapsedSeconds(startedAt: string | null, now: number): number | null {
  if (startedAt === null) return null
  const start = Date.parse(startedAt)
  if (!Number.isFinite(start) || !Number.isFinite(now)) return null
  return Math.max(0, Math.floor((now - start) / 1000))
}
