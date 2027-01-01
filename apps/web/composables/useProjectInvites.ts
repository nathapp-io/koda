import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'

export type InviteStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'CANCELLED'

/**
 * The public invite shape the API returns — never carries a raw token.
 *
 * Permissions P1 US-005 added the role-key fields, US-011 removed the legacy `role` enum:
 * `roleKey` is the project role the invite grants and `roleName` its label. Both are nullable
 * because an invite stored before the migration has no role row. The panel renders `roleName`,
 * never the raw key.
 */
export interface InviteDto {
  id: string
  email: string
  roleKey: string | null
  roleName: string | null
  status: InviteStatus
  inviterName: string | null
  expiresAt: string
  createdAt: string
}

/** One result class: an existing account is added, a new address is invited. */
export interface InviteCreateResultDto {
  outcome: 'ADDED' | 'INVITED'
  member?: Record<string, unknown>
  invite?: InviteDto
  /** Present only on INVITED: the one-time raw-token path (D526). */
  invitePath?: string
  emailed?: boolean
}

export interface InviteResendResultDto {
  invite: InviteDto
  invitePath: string
  emailed: boolean
}

/** Join a one-time invite path with the current origin for the admin to copy. */
export function inviteLink(path: string): string {
  return `${window.location.origin}${path}`
}

export function useProjectInvites(slug: string) {
  const { $api } = useApi()
  const base = apiPath`/projects/${slug}/invites`
  const invites = ref<InviteDto[]>([])
  /**
   * The latest list read. A resend refresh and a cancel refresh can overlap (resend an expired
   * invite, then cancel it while the first read is outstanding); latest-request-wins keeps the
   * slower earlier answer from restoring a row a newer answer already dropped.
   */
  let reads = 0

  async function load(): Promise<void> {
    const token = ++reads
    const list = await $api.get<InviteDto[]>(base)
    if (token !== reads) return
    invites.value = list
  }

  /** Permissions P1 US-014: a project role key, not the legacy ADMIN/DEVELOPER/VIEWER enum. */
  async function create(email: string, roleKey: string): Promise<InviteCreateResultDto> {
    return $api.post<InviteCreateResultDto>(base, { email, roleKey })
  }

  async function resend(id: string): Promise<InviteResendResultDto> {
    return $api.post<InviteResendResultDto>(base + apiPath`/${id}/resend`)
  }

  async function cancel(id: string): Promise<void> {
    await $api.delete(base + apiPath`/${id}`)
  }

  return { invites, load, create, resend, cancel }
}
