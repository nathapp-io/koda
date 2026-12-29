import * as z from 'zod'
import type { FleetRunnerSummary } from '~/lib/fleet-types'

/**
 * The rules of the start-mission form (missions-from-web US-005).
 *
 * The limits here are the API's own (`apps/api/src/fleet/missions/mission-input.ts` and `CreateMissionDto`),
 * repeated so the form refuses what the server would refuse before a request is sent. The server stays the
 * authority: a refusal it answers still reaches the person through `extractApiError` (US-006).
 */

type Translate = (key: string) => string

/** `MISSION_NAME_RE`: the name is also the mission branch's last segment. */
const MISSION_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/
const NAME_MAX_CHARS = 48
export const MISSION_MAX_PHASES = { min: 1, max: 200, default: 50 } as const
export const MISSION_PHASE_MINUTES = { min: 5, max: 240, default: 60 } as const
export const MISSION_COST_CAP_MAX_USD = 1000
/**
 * The API's cost-cap rule, `COST_RE` in `apps/api/src/fleet/flows/flow-input.ts`, which
 * `isValidCostCapUsd` applies to the decimal string it is sent: a whole amount with one to four decimal places.
 * A tolerance on the scaled number is not the same rule — `1.00000000001` clears any reasonable tolerance and
 * the API still refuses it.
 */
const COST_RE = /^\d+(?:\.\d{1,4})?$/
export const PLAN_PATH_MAX_CHARS = 512
export const PROTECTED_EXTRA_MAX_ENTRIES = 50
export const PROTECTED_PATTERN_MAX_CHARS = 200
/** Native agents only: an `acp:` model is a different backend's. */
const EXTERNAL_MODEL_PREFIX = 'acp:'
/** The option part of a model name: `openai/x` and `openai/x[high]` are one model. */
const MODEL_OPTION_RE = /\[[^[\]]*\]$/

/** The values of the form, as the fields keep them (`protectedPaths` is the textarea's text). */
export interface MissionStartValues {
  repoId: string
  planPath: string
  name: string
  model: string
  reviewModel: string
  costCapUsd: number
  maxPhases: number
  minutesPerPhase: number
  protectedPaths: string
}

/** A stored version of a thread's spec the plan comes from. */
export interface MissionPlanThread {
  threadId: string
  version: number
}

/** The create request body: the fields of `CreateMissionDto`. Exactly one of `planPath` and `planThread`. */
export interface MissionStartBody {
  repoId: string
  name: string
  planPath?: string
  planThread?: MissionPlanThread
  model: string
  reviewModel: string
  costCapUsd: number
  maxPhases?: number
  minutesPerPhase?: number
  protectedPaths?: string[]
}

/** The plan-file read's answer: `PlanFileListDto`. */
export interface MissionPlanFiles {
  ref: string
  files: string[]
  truncated: boolean
}

const hasControlCharacter = (value: string): boolean =>
  [...value].some(character => character.charCodeAt(0) <= 0x1f || character.charCodeAt(0) === 0x7f)

/** A native model name: what the API's `checkModel` refuses, refused here. */
export const invalidMissionModel = (model: string): boolean =>
  model.length === 0 || model.length > 200 || /\s/.test(model) || hasControlCharacter(model)
  || model.startsWith('-') || model.startsWith(EXTERNAL_MODEL_PREFIX)

/** `openai/gpt-5[high]` and `openai/gpt-5` are one model. */
export const missionModelWithoutOption = (model: string): string => model.replace(MODEL_OPTION_RE, '')

/**
 * The start form's schema. `fromThread` drops the plan-path requirement: a plan from a thread comes with the
 * thread's own stored version, and the form has no plan field at all (US-007).
 */
export function buildMissionStartSchema(t: Translate, fromThread: boolean): z.ZodType<MissionStartValues> {
  const errors = 'fleet.missions.start.errors.'
  const message = (field: string): string => t(`${errors}${field}`)
  const whole = (field: string, bounds: { min: number; max: number; default: number }) =>
    z.coerce.number({ error: message(field) }).int(message(field)).min(bounds.min, message(field)).max(bounds.max, message(field))
      .default(bounds.default)

  const form = z.object({
    repoId: z.string().trim().min(1, message('repoId')).max(64, message('repoId')),
    planPath: z.string().trim().max(PLAN_PATH_MAX_CHARS, message('planPath')).default(''),
    name: z.string().trim().regex(MISSION_NAME_RE, message('name')).max(NAME_MAX_CHARS, message('name')),
    model: z.string().trim().max(200, message('model')).refine(value => !invalidMissionModel(value), message('model')),
    reviewModel: z.string().trim().max(200, message('reviewModel'))
      .refine(value => !invalidMissionModel(value), message('reviewModel')),
    costCapUsd: z.coerce.number({ error: message('costCapUsd') })
      .gt(0, message('costCapUsd'))
      .max(MISSION_COST_CAP_MAX_USD, message('costCapUsd'))
      .refine(value => Number.isFinite(value) && COST_RE.test(String(value)), message('costCapUsd')),
    maxPhases: whole('maxPhases', MISSION_MAX_PHASES),
    minutesPerPhase: whole('minutesPerPhase', MISSION_PHASE_MINUTES),
    protectedPaths: z.string().default(''),
  })

  return form.superRefine((values, ctx) => {
    if (!fromThread && values.planPath === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['planPath'], message: message('planPath') })
    }
    if (!values.reviewModel.includes('/')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reviewModel'], message: message('reviewModel') })
    }
    else if (missionModelWithoutOption(values.reviewModel) === missionModelWithoutOption(values.model)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reviewModel'], message: message('reviewModel') })
    }
    const extra = protectedPathLines(values.protectedPaths)
    if (extra.length > PROTECTED_EXTRA_MAX_ENTRIES || extra.some(pattern => pattern.length > PROTECTED_PATTERN_MAX_CHARS)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['protectedPaths'], message: message('protectedPaths') })
    }
  })
}

/** The protected-path textarea, read as one pattern per line: blank lines are not patterns. */
export function protectedPathLines(text: string): string[] {
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
}

/** The create request body of the form's values. A plan thread and a plan path are never both sent. */
export function toMissionStartBody(values: MissionStartValues, planThread: MissionPlanThread | null): MissionStartBody {
  const protectedPaths = protectedPathLines(values.protectedPaths)
  const shared = {
    repoId: values.repoId,
    name: values.name,
    model: values.model,
    reviewModel: values.reviewModel,
    costCapUsd: Number(values.costCapUsd),
    maxPhases: Number(values.maxPhases),
    minutesPerPhase: Number(values.minutesPerPhase),
    ...(protectedPaths.length > 0 ? { protectedPaths } : {}),
  }
  if (planThread !== null) {
    return { ...shared, planThread: { threadId: planThread.threadId, version: planThread.version } }
  }
  return { ...shared, planPath: values.planPath }
}

/** A file whose own name says nothing about the work: it is named after the folder it holds the plan for. */
const FOLDER_NAMED_PLAN_FILES: readonly string[] = ['spec.md', 'plan.md', 'readme.md']

/** The file name without its extension; a name that starts with the dot has no extension. */
function withoutExtension(file: string): string {
  const dot = file.lastIndexOf('.')
  return dot > 0 ? file.slice(0, dot) : file
}

/**
 * The name the form suggests for a plan path: the file's own name (its folder's, for `spec.md`, `plan.md` and
 * `readme.md`), lowercased, with every run of other characters as one hyphen, cut at 48 characters and without a
 * hyphen at either end. A name of no ASCII letter or digit answers the empty text: the person types their own.
 */
export function suggestMissionName(planPath: string): string {
  const path = planPath.trim()
  const slash = path.lastIndexOf('/')
  const file = slash === -1 ? path : path.slice(slash + 1)
  const folderPath = slash === -1 ? '' : path.slice(0, slash)
  const folder = folderPath.slice(folderPath.lastIndexOf('/') + 1)
  const source = folder !== '' && FOLDER_NAMED_PLAN_FILES.includes(file.toLowerCase()) ? folder : withoutExtension(file)
  return source.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, NAME_MAX_CHARS).replace(/^-+|-+$/g, '')
}

/**
 * The model suggestions of the start form's two model fields. Only a suggestion: the fields accept any text.
 * The native models of the runners that can run a mission now — online and enabled — from both the reported
 * list and its catalog, each once and sorted.
 */
export function missionModels(runners: readonly FleetRunnerSummary[]): string[] {
  const models = runners
    .filter(runner => runner.online && runner.enabled)
    .flatMap(runner => [
      ...(runner.threadBackends?.native ?? []),
      ...(runner.threadBackends?.nativeCatalog ?? []),
    ])
  return [...new Set(models)].sort((a, b) => a.localeCompare(b))
}
