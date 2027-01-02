/**
 * Wire types of the operator's routes (US-004). Hand-written (the web has no generated client);
 * mirrors apps/api/src/fleet/operator/dto/fleet-operator.dto.ts.
 *
 * Enum-like fields are `string` on the wire so a newer API value degrades to a readable fallback
 * rather than breaking the page; the known values are the lists below.
 */
import type { AttentionItem } from '~/lib/fleet-dashboard-types'

/** Which findings a list asks for (`FINDING_STATES` on the API); open is the default. */
export const FINDING_STATES = ['open', 'closed'] as const
export type FindingState = (typeof FINDING_STATES)[number]

/** How a check's last run ended (`CHECK_OUTCOMES` on the API). */
export const CHECK_OUTCOMES = ['ok', 'partial', 'failed'] as const
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number]

/** Why a finding closed (`CLOSE_REASONS` on the API). */
export const CLOSE_REASONS = ['cleared', 'check_off'] as const
export type CloseReason = (typeof CLOSE_REASONS)[number]

/**
 * The outcomes of an action that are failures (`FAILED_OPERATOR_ACTION_OUTCOMES` on the API); a log
 * row with one of them is marked as an error. US-013 adds the two failures of a CI rerun.
 */
export const FAILED_ACTION_OUTCOMES = ['not_stopped', 'not_restarted', 'failed_again', 'not_rerun', 'not_cleaned'] as const

/** One of the operator's checks, as `GET /fleet/operator` answers it. */
export interface OperatorCheck {
  /** The check's id, which is the attention kind it watches. */
  id: string
  enabled: boolean
  lastRunAt: string | null
  lastOutcome: string | null
  /** Findings of this check that are open. */
  openFindings: number
}

/** A project that has a stored finding. */
export interface OperatorProject {
  id: string
  slug: string
}

/** US-013: one action's switch, as `GET /fleet/operator` answers it. A switch without a row is on. */
export interface OperatorActionSwitch {
  /** The action, which is the switch id: `stop_job` or `restart_runner`. */
  id: string
  enabled: boolean
}

/**
 * US-013: one stored action, as `GET /fleet/operator/actions` answers it. It holds no user and no
 * boot id: `silentSec` is a stop's silent time and `ignoredCancels` a restart's ignored cancels, and
 * each is null when it does not apply.
 */
export interface OperatorAction {
  id: string
  /** `stop_job`, `restart_runner` or `rerun_ci`; a newer kind stays readable through `humanizeCode`. */
  kind: string
  /** `pending`, `stopped`, `ended`, `not_stopped`, `restarted`, `not_restarted`, `passed`, `failed_again`,
   * `not_rerun` or `superseded`. */
  outcome: string
  subjectId: string
  subjectName: string
  /** The slug of the action's project of today; null for a restart. */
  projectSlug: string | null
  startedAt: string
  /** Null while the action is still `pending`. */
  finishedAt: string | null
  silentSec: number | null
  ignoredCancels: number | null
  /** US-013: the GitHub Actions run page of a `rerun_ci`; null for another kind. */
  url: string | null
  /** US-013: the CI jobs a `rerun_ci` retried; null for another kind. */
  ciJobs: string[] | null
  /** US-017: process evidence for a `stop_leftovers`; null for other actions. */
  processes: number | null
  /** US-017: program names from a `stop_leftovers`; null for other actions. */
  programs: string[] | null
}

/** `GET /fleet/operator`: every check, each action's switch and the projects that have a finding. */
export interface OperatorOverview {
  /** The server's time of the answer; every age is measured against it, never the browser's clock. */
  generatedAt: string
  checks: OperatorCheck[]
  /**
   * US-013: optional. An API that does not send it has no action switches, so the page shows no
   * Actions section and never reads the action log.
   */
  actions?: OperatorActionSwitch[]
  projects: OperatorProject[]
}

/** One attention item over time, as `GET /fleet/operator/findings` answers it. */
export interface OperatorFinding {
  id: string
  /** The check that found it (`OPERATOR_CHECK_IDS`). */
  checkId: string
  severity: string
  openedAt: string
  /** When the check last answered it; the word ages are measured from here. */
  lastSeenAt: string
  closedAt: string | null
  /** `cleared` or `check_off`; a newer value stays readable through `humanizeCode`. */
  closeReason: string | null
  /**
   * The attention item as the check last answered it; its `projectSlug` is the project's slug of
   * today, and null for a finding without a project.
   */
  item: AttentionItem
}

/** What the findings list asks for. */
export interface FindingsQuery {
  state: FindingState
  /** A project to narrow to; null asks for every finding (`All projects`). */
  projectId: string | null
  /** 1-based page. */
  current: number
}

/** The list query: `state` and `current` always travel; `projectId` only when a project is chosen. */
export function findingsQuery(q: FindingsQuery): Record<string, string> {
  return {
    state: q.state,
    current: String(q.current),
    ...(q.projectId === null ? {} : { projectId: q.projectId }),
  }
}

/** What the action log asks for. */
export interface ActionsQuery {
  /** A project to narrow to; null asks for every action (`All projects`). */
  projectId: string | null
  /** 1-based page. */
  current: number
}

/** The log query: `current` always travels; `projectId` only when a project is chosen. */
export function actionsQuery(q: ActionsQuery): Record<string, string> {
  return {
    current: String(q.current),
    ...(q.projectId === null ? {} : { projectId: q.projectId }),
  }
}
