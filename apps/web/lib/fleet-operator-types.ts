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

/** `GET /fleet/operator`: every check and the projects that have a finding. */
export interface OperatorOverview {
  /** The server's time of the answer; every age is measured against it, never the browser's clock. */
  generatedAt: string
  checks: OperatorCheck[]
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
