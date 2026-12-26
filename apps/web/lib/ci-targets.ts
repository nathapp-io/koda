/**
 * CI targets, the copies of a secret on GitHub and GitLab: the API's `CiTargetDto`, and the rules the
 * screens share. The web has no generated API client, so these mirror the API.
 */
import type { CiTargetCounts } from '~/lib/secrets'
import type { FleetProvider } from '~/lib/fleet-types'

export type CiTargetKind = 'GITHUB_REPO' | 'GITHUB_ENVIRONMENT' | 'GITLAB_PROJECT'
export type CiTargetState = 'removing' | 'failed' | 'off' | 'synced' | 'pending'

export const CI_SYNC_FAILURES = [
  'store_unavailable', 'provider_unreachable', 'provider_error',
  'permission_missing', 'token_missing', 'token_invalid', 'destination_missing',
  'already_exists', 'value_not_maskable', 'value_too_long', 'hiding_unsupported', 'value_refused',
  'name_reserved', 'project_deleted',
  // Answered only when a sync token is saved; no copy carries it.
  'token_scope_missing',
] as const
export type CiSyncFailure = (typeof CI_SYNC_FAILURES)[number]

/** One target as the API answers it: metadata only. */
export interface CiTargetRow {
  id: string
  repoId: string
  /** `owner/name`. */
  repo: string
  kind: CiTargetKind
  /** GitHub environment; `*` for GitLab; empty for a repository secret. */
  environment: string
  name: string
  protected: boolean
  replaceExisting: boolean
  state: CiTargetState
  version: number | null
  syncedAt: string | null
  failure: CiSyncFailure | null
  failureTemporary: boolean | null
  failedAt: string | null
  changedOutside: boolean | null
  createdAt: string
}

/** The add body, without the proof of identity. */
export interface CiTargetInput {
  repoId: string
  kind: CiTargetKind
  environment?: string
  name?: string
  protected?: boolean
  replaceExisting?: boolean
}

/** A repo a target may point at; its forge decides the kinds on offer. */
export interface CiRepoChoice {
  id: string
  label: string
  provider?: FleetProvider
  /** The slug of the repo's project, where the list names one. */
  projectSlug?: string
}

export function forgeOf(kind: CiTargetKind): 'GitHub' | 'GitLab' {
  return kind === 'GITLAB_PROJECT' ? 'GitLab' : 'GitHub'
}

/** The failures whose sentence ends in something to do. */
const ASKS_FOR_ACTION: readonly CiSyncFailure[] = [
  'permission_missing', 'token_missing', 'token_invalid', 'token_scope_missing', 'destination_missing',
  'value_not_maskable', 'value_too_long', 'value_refused',
  'name_reserved', 'project_deleted',
]

/**
 * The sentence for a failed copy; a word this web does not know yet gets the general one. A person who may not
 * change the secret is told who must act, not to act.
 */
export function failureKey(target: Pick<CiTargetRow, 'failure' | 'kind'>, canUpdate = true): string {
  const { failure, kind } = target
  const known = failure !== null && CI_SYNC_FAILURES.includes(failure)
  const asks = !known || ASKS_FOR_ACTION.includes(failure)
  const root = !canUpdate && asks ? 'secrets.ci.failuresForReaders' : 'secrets.ci.failures'
  if (!known) return `${root}.unknown`
  if (failure === 'permission_missing') return `${root}.${failure}.${kind}`
  // A GitHub token is koda's own; a GitLab one is the repo's sync token, which a person saves.
  if (failure === 'token_invalid') return `${root}.${failure}.${forgeOf(kind).toLowerCase()}`
  return `${root}.${failure}`
}

/** The same failure in a few words, for a line that names no single copy. */
export function ciFailureReasonKey(failure: string | null | undefined): string {
  const known = (CI_SYNC_FAILURES as readonly string[]).includes(failure ?? '')
  return `secrets.ci.reasons.${known ? failure : 'unknown'}`
}

/** Consent to overwrite was given and the copy has not been written since. */
export function replacementQueued(target: Pick<CiTargetRow, 'failure' | 'replaceExisting'>): boolean {
  return target.failure === 'already_exists' && target.replaceExisting
}

/** koda still has work to do on this copy, so the list is worth reading again. */
export function isWaiting(target: CiTargetRow): boolean {
  return target.state === 'pending' || target.state === 'removing' || replacementQueued(target)
}

/** Targets that are not being removed: the ones a disable or a delete still has to deal with. */
export function liveCount(counts: CiTargetCounts | null | undefined): number {
  return counts ? counts.synced + counts.pending + counts.failed + counts.off : 0
}

export function totalCount(counts: CiTargetCounts | null | undefined): number {
  return counts ? liveCount(counts) + counts.removing : 0
}

/** What a table cell says: the worst first, off only when there is nothing else, and removing always. */
export function countParts(counts: CiTargetCounts | null | undefined): Array<[CiTargetState, number]> {
  if (!counts) return []
  const present = (states: readonly CiTargetState[]) =>
    states.filter((state) => counts[state] > 0).map((state): [CiTargetState, number] => [state, counts[state]])
  const main = present(['failed', 'pending', 'synced'])
  return [...(main.length > 0 ? main : present(['off'])), ...present(['removing'])]
}

type Translate = (key: string, named?: Record<string, unknown>) => string

/** Which copy is meant: one repo can hold the same name as a repository secret and in each environment. */
export function whereText(t: Translate, copy: Pick<CiTargetRow, 'repo' | 'kind' | 'environment' | 'protected'>): string {
  const { repo, kind, environment } = copy
  if (kind === 'GITHUB_ENVIRONMENT') return t('secrets.ci.where', { repo, place: environment })
  const place = kind === 'GITHUB_REPO' ? 'repository' : copy.protected ? 'protected' : 'all'
  return t('secrets.ci.where', { repo, place: t(`secrets.ci.place.${place}`) })
}

/** The failed rows as they stood when a sync was asked for, by target id. */
export type FailedRows = Record<string, Pick<CiTargetRow, 'state' | 'failedAt'>>

export function failedRows(targets: readonly CiTargetRow[]): FailedRows {
  return Object.fromEntries(targets
    .filter((target) => target.failure !== null)
    .map(({ id, state, failedAt }) => [id, { state, failedAt }]))
}

/** Nothing new has been heard of this failed row since the sync: the same state and the same failure time. */
export function isRetrying(target: CiTargetRow, before: FailedRows): boolean {
  const was = before[target.id]
  return was !== undefined && target.failure !== null && target.state === was.state && target.failedAt === was.failedAt
}
