/**
 * The named-secret types and the few rules the screens need. The web has no generated API client, so
 * these mirror the API's `SecretDto` and store-status shapes. The API validates every write; the only
 * name rule repeated here is presence and length.
 */
export type SecretLevel = 'LOW' | 'STANDARD' | 'HIGH'
export type SecretDelivery = 'JOB_VARIABLE' | 'MASKED_VARIABLE' | 'CI_SECRET'

/** One secret as the API answers it: metadata only, never the value. */
export interface SecretRow {
  id: string
  scope: 'GLOBAL' | 'PROJECT' | 'REPO'
  projectId: string | null
  repoId: string | null
  name: string
  level: SecretLevel
  deliveries: SecretDelivery[]
  version: number
  storeId: string
  disabled: boolean
  createdById: string
  updatedById: string
  createdAt: string
  updatedAt: string
}

/** The secret stores and which store each level is bound to. */
export interface SecretStoreStatus {
  stores: Array<{ id: string; kind: string; reachable: boolean; locked: boolean }>
  bindings: Array<{ level: SecretLevel; storeId: string | null; offBoundStore: number }>
}

export const SECRET_NAME_MAX_LENGTH = 128

/** The levels a new secret may be given in the web. */
export const OFFERED_LEVELS: readonly SecretLevel[] = ['LOW', 'STANDARD']

/** The deliveries the web offers for a secret of this level. */
export function offeredDeliveries(level: SecretLevel): readonly SecretDelivery[] {
  return level === 'LOW' ? ['JOB_VARIABLE'] : []
}

export function scopeOf(row: SecretRow): 'global' | 'project' | 'repo' {
  if (row.scope === 'GLOBAL') return 'global'
  return row.scope === 'PROJECT' ? 'project' : 'repo'
}

export function deliversToJobs(row: SecretRow): boolean {
  return row.deliveries.includes('JOB_VARIABLE')
}

export function nameProblem(name: string): 'empty' | 'tooLong' | null {
  if (name.trim() === '') return 'empty'
  return name.length > SECRET_NAME_MAX_LENGTH ? 'tooLong' : null
}
