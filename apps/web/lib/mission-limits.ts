import * as z from 'zod'
import type { MissionDetailDto } from '~/lib/fleet-missions'
import {
  invalidMissionModel, missionModelWithoutOption, MISSION_COST_CAP_MAX_USD, MISSION_MAX_PHASES,
} from '~/lib/mission-start'

export interface MissionLimitsValues { costCapUsd: number; maxPhases: number; model: string; reviewModel: string }
export interface MissionLimitsBody { costCapUsd?: number; maxPhases?: number; model?: string; reviewModel?: string }

type Translate = (key: string) => string
const COST_RE = /^\d+(?:\.\d{1,4})?$/

/** Build the localized limits schema against the mission snapshot being edited. */
export function buildMissionLimitsSchema(t: Translate, mission: MissionDetailDto): z.ZodType<MissionLimitsValues> {
  const key = (name: string): string => t(`fleet.missions.limits.errors.${name}`)
  const schema = z.object({
    costCapUsd: z.coerce.number({ error: key('costCapUsd') }).gt(0, key('costCapUsd')).max(MISSION_COST_CAP_MAX_USD, key('costCapUsd'))
      .refine(value => Number.isFinite(value) && COST_RE.test(String(value)), key('costCapUsd')),
    maxPhases: z.coerce.number({ error: key('maxPhases') }).int(key('maxPhases')).min(MISSION_MAX_PHASES.min, key('maxPhases')).max(MISSION_MAX_PHASES.max, key('maxPhases')),
    model: z.string().trim().max(200, key('model')).refine(value => !invalidMissionModel(value), key('model')),
    reviewModel: z.string().trim(),
  })
  return schema.superRefine((values, ctx) => {
    const budgetChanged = values.costCapUsd !== Number(mission.costCapUsd)
    const phasesChanged = values.maxPhases !== mission.maxPhases
    if (budgetChanged && values.costCapUsd < Number(mission.spentUsd)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['costCapUsd'], message: key('costCapBelowSpent') })
    }
    const lastPhase = mission.phases.reduce((max, phase) => Math.max(max, phase.number), 0)
    if (phasesChanged && values.maxPhases < lastPhase) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['maxPhases'], message: key('maxPhasesBelowDone') })
    }
    if (mission.reviewModel !== null) {
      if (invalidMissionModel(values.reviewModel) || !values.reviewModel.includes('/')
        || missionModelWithoutOption(values.reviewModel) === missionModelWithoutOption(values.model)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reviewModel'], message: key('reviewModel') })
      }
    }
  })
}

/** Return only changed fields; a mission without a review model cannot acquire one. */
export function toMissionLimitsBody(values: MissionLimitsValues, mission: MissionDetailDto): MissionLimitsBody {
  return {
    ...(values.costCapUsd !== Number(mission.costCapUsd) ? { costCapUsd: values.costCapUsd } : {}),
    ...(values.maxPhases !== mission.maxPhases ? { maxPhases: values.maxPhases } : {}),
    ...(values.model !== mission.model ? { model: values.model } : {}),
    ...(mission.reviewModel !== null && values.reviewModel !== mission.reviewModel ? { reviewModel: values.reviewModel } : {}),
  }
}

/** Raises and model changes need approval; lowering limits does not. */
export function limitsNeedApproval(values: MissionLimitsValues, mission: MissionDetailDto): boolean {
  return values.costCapUsd > Number(mission.costCapUsd) || values.maxPhases > mission.maxPhases
    || values.model !== mission.model || (mission.reviewModel !== null && values.reviewModel !== mission.reviewModel)
}
