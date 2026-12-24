/** Web copy of the API's `apps/api/src/fleet/mocks/dto/mock.dto.ts`. Dates arrive as ISO strings. */

/** One stored version of a mock. */
export interface MockVersionDto {
  version: number
  bytes: number
  note: string
  toolCallId: string | null
  createdAt: string
  expired: boolean
}

/** Who approved a version of a mock. */
export interface MockApproverDto {
  type: 'USER' | 'AGENT'
  id: string
  name: string
}

/** A versioned HTML mock of a thread. `versions` is newest first. */
export interface MockDto {
  id: string
  title: string
  slug: string
  status: string
  latestVersion: number
  threadId: string
  ticketId: string | null
  updatedAt: string
  /** The approved version; null until one is approved. */
  approvedVersion: number | null
  approvedAt: string | null
  approvedBy: MockApproverDto | null
  versions: MockVersionDto[]
  /** Top-level comments that are neither resolved nor deleted. */
  openComments: number
  /** Open comments not yet sent to the agent. */
  unsentComments: number
  threadArchived: boolean
  /** The thread has a message in a turn or queued for one. An older API omits it, which reads as false. */
  threadTurnOpen?: boolean
  /** The repositories the mock is aimed at; empty for the default. An id may no longer be a live worktree. */
  targetRepoIds?: string[]
}

/** One mock of the project's list: no versions and no HTML. The titles and the ref are untrusted text. */
export interface MockListItemDto {
  id: string
  title: string
  slug: string
  status: string
  latestVersion: number
  approvedVersion: number | null
  threadId: string
  threadTitle: string
  ticketId: string | null
  ticketRef: string | null
  openComments: number
  updatedAt: string
}

export interface MockListDto {
  items: MockListItemDto[]
  total: number
  page: number
  limit: number
}
