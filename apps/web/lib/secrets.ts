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
  /**
   * How many CI targets are in each state; null when a change was answered without them, and optional for
   * older fixtures.
   */
  ciTargets?: CiTargetCounts | null
}

export interface CiTargetCounts {
  synced: number
  pending: number
  failed: number
  off: number
  removing: number
}

/** The secret stores and which store each level is bound to. */
export interface SecretStoreStatus {
  stores: Array<{ id: string; kind: string; reachable: boolean; locked: boolean }>
  bindings: Array<{ level: SecretLevel; storeId: string | null; offBoundStore: number }>
}

export const SECRET_NAME_MAX_LENGTH = 128

/** The levels a new secret may be given in the web. */
export const OFFERED_LEVELS: readonly SecretLevel[] = ['LOW', 'STANDARD']

/** The deliveries the web can switch on; a masked variable is not one of them yet. */
export type OfferedDelivery = 'JOB_VARIABLE' | 'CI_SECRET'

/** The deliveries the web offers for a secret of this level. */
export function offeredDeliveries(level: SecretLevel): readonly OfferedDelivery[] {
  if (level === 'LOW') return ['JOB_VARIABLE']
  return level === 'STANDARD' ? ['CI_SECRET'] : []
}

/** The words of each delivery: its column label, form checkbox, menu item, proof and toast. */
export const DELIVERY_KEYS: Record<OfferedDelivery, {
  label: string
  check: string
  hint: string
  actionOn: string
  actionOff: string
  menuLabelOn: string
  menuLabelOff: string
  proofOn: string
  proofOff: string
  toastOn: string
  toastOff: string
}> = {
  JOB_VARIABLE: {
    label: 'secrets.jobVariable',
    check: 'secrets.deliver',
    hint: 'secrets.deliverHint',
    actionOn: 'secrets.actions.deliverOn',
    actionOff: 'secrets.actions.deliverOff',
    menuLabelOn: 'secrets.actionLabels.deliverOn',
    menuLabelOff: 'secrets.actionLabels.deliverOff',
    proofOn: 'secrets.proof.deliverOn',
    proofOff: 'secrets.proof.deliverOff',
    toastOn: 'secrets.toast.deliveryOn',
    toastOff: 'secrets.toast.deliveryOff',
  },
  CI_SECRET: {
    label: 'secrets.ci.delivery.label',
    check: 'secrets.ci.delivery.check',
    hint: 'secrets.ci.delivery.hint',
    actionOn: 'secrets.ci.delivery.actionOn',
    actionOff: 'secrets.ci.delivery.actionOff',
    menuLabelOn: 'secrets.ci.delivery.menuLabelOn',
    menuLabelOff: 'secrets.ci.delivery.menuLabelOff',
    proofOn: 'secrets.ci.delivery.proofOn',
    proofOff: 'secrets.ci.delivery.proofOff',
    toastOn: 'secrets.ci.delivery.toastOn',
    toastOff: 'secrets.ci.delivery.toastOff',
  },
}

export function scopeOf(row: SecretRow): 'global' | 'project' | 'repo' {
  if (row.scope === 'GLOBAL') return 'global'
  return row.scope === 'PROJECT' ? 'project' : 'repo'
}

export function delivers(row: SecretRow, delivery: SecretDelivery): boolean {
  return row.deliveries.includes(delivery)
}

export function nameProblem(name: string): 'empty' | 'tooLong' | null {
  if (name.trim() === '') return 'empty'
  return name.length > SECRET_NAME_MAX_LENGTH ? 'tooLong' : null
}
