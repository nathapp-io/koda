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
  versions: MockVersionDto[]
  /** Top-level comments that are neither resolved nor deleted. */
  openComments: number
  /** Open comments not yet sent to the agent. */
  unsentComments: number
  threadArchived: boolean
}
