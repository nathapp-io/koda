/**
 * The token koda writes a GitLab repo's CI variables with, as the API answers it (`CiTokenDto`; the web
 * has no generated client). The token itself is never part of an answer.
 */
import type { CiSyncFailure, CiTargetRow } from '~/lib/ci-targets'

export interface CiSyncTokenStatus {
  configured: boolean
  username: string | null
  expiresAt: string | null
  invalid: boolean
  savedAt: string | null
}

/** What the person may do with the token of one project's repos. */
export interface CiTokenRights {
  read: boolean
  update: boolean
}

/** The failures a newly saved token may clear: the API queues these again. */
export const SYNC_TOKEN_FAILURES: readonly CiSyncFailure[] = ['token_missing', 'token_invalid', 'permission_missing']

export function needsSyncToken(target: Pick<CiTargetRow, 'kind' | 'failure'>): boolean {
  return target.kind === 'GITLAB_PROJECT' && target.failure !== null && SYNC_TOKEN_FAILURES.includes(target.failure)
}

const EXPIRY_WARNING_MS = 14 * 86_400_000

/** How a token's expiry reads at `now`: null while there is nothing to warn about. */
export function expiryState(expiresAt: string | null, now: number): 'expired' | 'expiring' | null {
  const left = expiresAt === null ? Number.NaN : Date.parse(expiresAt) - now
  if (Number.isNaN(left)) return null
  if (left <= 0) return 'expired'
  return left <= EXPIRY_WARNING_MS ? 'expiring' : null
}
