/** Web copy of the API's `apps/api/src/fleet/mocks/dto/mock-comment.dto.ts`. Dates arrive as ISO strings. */

/** Where on a mock version a comment is pinned. `selector` starts at `body`; `x` and `y` are fractions, 0..1. */
export interface MockAnchor {
  mockElementId?: string
  selector: string
  text: string
  x: number
  y: number
  frameWidth: number
}

export interface MockCommentPrincipalDto {
  /** `ASSISTANT` is a thread's assistant acting for a person; `id` and `name` are that person's. */
  type: 'USER' | 'AGENT' | 'ASSISTANT'
  id: string
  name: string
}

/** A comment on a mock. `body` is untrusted text, empty once deleted; `replies` is oldest first, empty for a reply. */
export interface MockCommentDto {
  id: string
  mockId: string
  version: number
  parentId: string | null
  author: MockCommentPrincipalDto
  body: string
  anchor: MockAnchor | null
  resolvedAt: string | null
  resolvedBy: MockCommentPrincipalDto | null
  sentAt: string | null
  /** True while a send held for approval covers the comment and it is not yet sent. */
  pendingSend: boolean
  createdAt: string
  editedAt: string | null
  deleted: boolean
  replies: MockCommentDto[]
}
