/**
 * #684: the flow-bundle summary an approval card shows above the frozen input.
 *
 * The API answers `details` for `rest:fleet-thread-flow.bundle` and `assistant:koda_start_flow`
 * requests as `{ kind: 'flowBundle', threadId, totalCostCapUsd, repos: [...], roles? }`. `roles` (A-M1) is optional: a
 * request stored before it existed, or one whose roles are malformed, still renders without them. `details` is an open
 * record on the wire, so every field is checked here; anything off yields no summary, never a throw.
 */
import { formatUsd } from '~/lib/fleet-jobs'

/** How many leading characters of a spec sha the summary shows. */
export const FLOW_BUNDLE_SHA_LENGTH = 12

export interface FlowBundleRepoRow {
  repo: string
  /** The branch the feature runs on: `feat/<feature>`. */
  branch: string
  shortSha: string
  cap: string
  /** #849: refs of the tickets the flow delivers; null for a request that does not say. */
  tickets: string[] | null
}

/** The reviewer and supervisor every flow of the bundle runs with. */
export interface FlowBundleRoles {
  reviewer: string
  supervisor: string
}

export interface FlowBundleSummary {
  threadId: string
  rows: FlowBundleRepoRow[]
  total: string
  /** Null for a request that carries no (or unreadable) roles. */
  roles: FlowBundleRoles | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

const isDecimal = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))

function repoRowOf(value: unknown): FlowBundleRepoRow | null {
  if (!isRecord(value)) return null
  const { repo, feature, specSha, costCapUsd, tickets } = value
  if (!nonEmptyString(repo) || !nonEmptyString(feature) || !nonEmptyString(specSha) || !isDecimal(costCapUsd)) return null
  return { repo, branch: `feat/${feature}`, shortSha: specSha.slice(0, FLOW_BUNDLE_SHA_LENGTH), cap: formatUsd(costCapUsd), tickets: Array.isArray(tickets) && tickets.every(nonEmptyString) ? tickets : null }
}

function rolesOf(value: unknown): FlowBundleRoles | null {
  if (!isRecord(value)) return null
  const { reviewer, supervisor } = value
  return nonEmptyString(reviewer) && nonEmptyString(supervisor) ? { reviewer, supervisor } : null
}

/** The summary of a `flowBundle` details record, or null when it is another kind or any field is bad. */
export function flowBundleSummaryOf(details: unknown): FlowBundleSummary | null {
  if (!isRecord(details) || details.kind !== 'flowBundle') return null
  if (!nonEmptyString(details.threadId) || !isDecimal(details.totalCostCapUsd) || !Array.isArray(details.repos)) return null
  const rows = details.repos.map(repoRowOf)
  if (rows.length === 0 || rows.some((row) => row === null)) return null
  return { threadId: details.threadId, rows: rows as FlowBundleRepoRow[], total: formatUsd(details.totalCostCapUsd), roles: rolesOf(details.roles) }
}

/** The thread page of a bundle, or null when the request names no project slug. */
export function flowBundleThreadPath(slug: string | null | undefined, threadId: string): string | null {
  return nonEmptyString(slug) ? `/${encodeURIComponent(slug)}/threads/${encodeURIComponent(threadId)}` : null
}
