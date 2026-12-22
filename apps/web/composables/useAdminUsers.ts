import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'

/** A row of `GET /admin/users`. Permissions P1 US-011: the legacy `role` enum is not in the response. */
export interface AdminUser {
  id: string
  email: string
  name: string | null
  disabled: boolean
  /** account-2fa US-009/US-015: whether an enabled `UserTwoFactor` row exists. */
  twoFactorEnabled: boolean
  /** account-passkeys US-008/US-013: how many passkeys the account holds (0 = no row to offer removing). */
  passkeyCount: number
  createdAt: string
}

export interface AdminUserPage {
  records: AdminUser[]
  total: number
  current: number
  size: number
  hasNext: boolean
  hasPrev: boolean
}

export interface NewUser {
  email: string
  name: string
  password: string
}

/**
 * What the approval-gated reset answered: the updated user row, or the approval request that will
 * perform the reset once it is decided. `kind` is the discriminator so no caller can mistake a queued
 * request for a completed one.
 */
export type ResetTwoFactorOutcome =
  | { kind: 'saved'; user: AdminUser }
  | { kind: 'pending'; request: ApprovalRequestSummary }

export function buildUserQuery(filters: { email?: string; page?: number }): Record<string, string> {
  const query: Record<string, string> = {}
  const email = filters.email?.trim()
  if (email) query.email = email
  if (filters.page && filters.page > 1) query.current = String(filters.page)
  return query
}

export function useAdminUsers() {
  const { $api } = useApi()
  const users = ref<AdminUser[]>([])
  const total = ref(0)
  const page = ref(1)
  const hasNext = ref(false)
  const pending = ref(false)

  async function load(filters: { email?: string; page?: number } = {}): Promise<void> {
    pending.value = true
    try {
      const res = await $api.get<AdminUserPage>('/admin/users', { query: buildUserQuery(filters) })
      users.value = res.records ?? []
      total.value = res.total ?? 0
      page.value = res.current ?? 1
      hasNext.value = res.hasNext === true
    } finally {
      pending.value = false
    }
  }

  function replace(updated: AdminUser): void {
    users.value = users.value.map((u) => (u.id === updated.id ? updated : u))
  }

  async function createUser(input: NewUser): Promise<AdminUser> {
    return $api.post<AdminUser>('/admin/users', { ...input })
  }

  async function setDisabled(id: string, disabled: boolean): Promise<void> {
    replace(await $api.patch<AdminUser>(apiPath`/admin/users/${id}`, { disabled }))
  }

  /**
   * account-2fa US-015: an admin clears another user's second factor. The route is approval-gated, so
   * a 202 answers with an `ApprovalRequestSummary` (the `permissionKey` marker) instead of the row —
   * that is a queued request, not a changed user, so it never replaces the listed row.
   *
   * The two answers are told apart here, once, and handed back as a discriminated result (the shape
   * `useProviderCredentials` uses for its gated writes): a caller that reported "reset" for a queued
   * request would be claiming a change nothing has made yet.
   */
  async function resetTwoFactor(id: string): Promise<ResetTwoFactorOutcome> {
    return postUserAction(apiPath`/admin/users/${id}/2fa/reset`)
  }

  /**
   * account-passkeys US-013: an admin removes every passkey of another user. Same approval-gated
   * route shape as Reset 2FA — the API answers either the updated row or the queued request — so it
   * goes through the same discrimination and never replaces a row the change has not reached.
   */
  async function removePasskeys(id: string): Promise<ResetTwoFactorOutcome> {
    return postUserAction(apiPath`/admin/users/${id}/remove-passkeys`)
  }

  /** One approval-gated user write: the updated row replaces the listed one, a queued request does not. */
  async function postUserAction(path: string): Promise<ResetTwoFactorOutcome> {
    const data = await $api.post<AdminUser | ApprovalRequestSummary>(path)
    if (pendingApproval(data, 'user.update')) return { kind: 'pending', request: data }
    replace(data)
    return { kind: 'saved', user: data }
  }

  return { users, total, page, hasNext, pending, load, createUser, setDisabled, resetTwoFactor, removePasskeys }
}
