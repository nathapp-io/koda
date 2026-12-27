/**
 * The named-secret stores of the web: one instance of `useSecrets` owns one scope, the GLOBAL list
 * (`/fleet/secrets`) or a project's (`/projects/:slug/secrets`), and `useSecretStores` reads the
 * secret stores' status.
 *
 * Every write carries a fresh proof of identity in its body, beside the route's own fields. A value
 * only passes through to the request: rows are what the API answers, which never includes it. Errors
 * are rethrown untouched, because the screens decide what each status means.
 */
import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { FLEET_LIST_SIZE } from '~/lib/fleet-types'
import type { FleetPage } from '~/lib/fleet-types'
import type { SecretDelivery, SecretLevel, SecretRow, SecretStoreStatus } from '~/lib/secrets'

/** The scope an instance reads and writes. A project's slug is required for the project form. */
export type SecretsScope = { kind: 'global' } | { kind: 'project'; slug: string }

/** The proof fields a write sends; the route's fields are spread after them, so they always win. */
export type IdentityProof = Record<string, unknown>

/** The add body. `repoId` is the project form's optional REPO override. */
export interface SecretInput {
  name: string
  level: SecretLevel
  value: string
  deliveries: SecretDelivery[]
  /** Sent only with the masked delivery. */
  maskHosts?: string[]
  repoId?: string
}

export function listPath(scope: SecretsScope): string {
  return scope.kind === 'global' ? '/fleet/secrets' : apiPath`/projects/${scope.slug}/secrets`
}

/** One secret under the scope's list path; the id is one path segment, never a second segment. */
export function itemPath(scope: SecretsScope, id: string): string {
  return `${listPath(scope)}/${encodeURIComponent(id)}`
}

export function useSecrets(scope: SecretsScope) {
  const { $api } = useApi()
  const secrets = ref<SecretRow[]>([])
  const pending = ref(false)
  /** The page being browsed. A plain `load()` reloads it, so Refresh never jumps back to page one. */
  const current = ref(1)
  const total = ref(0)
  const hasNext = ref(false)
  const hasPrev = ref(false)

  async function load(targetPage: number = current.value): Promise<void> {
    const page = Math.max(1, Math.trunc(targetPage) || 1)
    pending.value = true
    try {
      const result = await $api.get<FleetPage<SecretRow>>(listPath(scope), {
        query: { size: String(FLEET_LIST_SIZE), ...(page > 1 ? { current: String(page) } : {}) },
      })
      secrets.value = result.records ?? []
      current.value = typeof result.current === 'number' && result.current > 0 ? result.current : page
      total.value = typeof result.total === 'number' ? result.total : secrets.value.length
      hasNext.value = result.hasNext === true
      hasPrev.value = result.hasPrev === true || current.value > 1
    } finally {
      pending.value = false
    }
  }

  async function create(input: SecretInput, proof: IdentityProof): Promise<SecretRow> {
    const { name, level, value, deliveries, maskHosts, repoId } = input
    const row = await $api.post<SecretRow>(listPath(scope), {
      ...proof,
      name,
      level,
      value,
      deliveries,
      ...(maskHosts !== undefined ? { maskHosts } : {}),
      ...(repoId !== undefined ? { repoId } : {}),
    })
    secrets.value = [...secrets.value, row]
    return row
  }

  async function update(id: string, fields: Record<string, unknown>, proof: IdentityProof): Promise<SecretRow> {
    const row = await $api.patch<SecretRow>(itemPath(scope, id), { ...proof, ...fields })
    // A change answered without counts keeps the last ones read, until the next list read.
    secrets.value = secrets.value.map((existing) => (existing.id === row.id
      ? { ...row, ciTargets: row.ciTargets ?? existing.ciTargets }
      : existing))
    return row
  }

  function rotate(id: string, value: string, proof: IdentityProof): Promise<SecretRow> {
    return update(id, { value }, proof)
  }

  function setDisabled(id: string, disabled: boolean, proof: IdentityProof): Promise<SecretRow> {
    return update(id, { disabled }, proof)
  }

  /** `maskHosts` is sent to set the hosts or to empty them; without it the API keeps the ones it holds. */
  function setDeliveries(id: string, deliveries: SecretDelivery[], proof: IdentityProof, maskHosts?: string[]): Promise<SecretRow> {
    return update(id, { deliveries, ...(maskHosts !== undefined ? { maskHosts } : {}) }, proof)
  }

  /** Project scope only: a repo id makes it that repo's secret, null moves it back to the project. */
  async function moveToRepo(id: string, repoId: string | null, proof: IdentityProof): Promise<SecretRow> {
    if (scope.kind !== 'project') throw new Error('moveToRepo: only a project secret can move to a repo')
    return update(id, { repoId }, proof)
  }

  /** `keepForgeCopies` is sent only for a secret with CI copies: it leaves them on the forges. */
  async function remove(id: string, proof: IdentityProof, keepForgeCopies?: boolean): Promise<void> {
    await $api.delete(itemPath(scope, id), { body: { ...proof, ...(keepForgeCopies !== undefined ? { keepForgeCopies } : {}) } })
    secrets.value = secrets.value.filter((row) => row.id !== id)
  }

  return {
    secrets, pending, current, total, hasNext, hasPrev,
    load, create, rotate, setDisabled, setDeliveries, moveToRepo, remove,
  }
}

export function useSecretStores() {
  const { $api } = useApi()
  const status = ref<SecretStoreStatus | null>(null)
  const pending = ref(false)

  /** A failed read rethrows and leaves the last answer in place. */
  async function load(): Promise<void> {
    pending.value = true
    try {
      status.value = await $api.get<SecretStoreStatus>('/fleet/secret-stores')
    } finally {
      pending.value = false
    }
  }

  return { status, pending, load }
}
