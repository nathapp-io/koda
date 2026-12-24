/**
 * Where the viewer's mock lives. A mock of a REPO or PROJECT thread is read through its project's routes, a mock of a
 * WORKSPACE thread through that thread's routes; the viewer and its composables build no mock path of their own.
 */
import { apiPath } from '~/lib/api-path'

export interface MockApiFeatures {
  approval: boolean
  targets: boolean
  publishHint: boolean
}

export interface MockApi {
  kind: 'project' | 'workspace'
  mock: (id: string) => string
  content: (id: string, version: number) => string
  comments: (id: string) => string
  comment: (id: string, commentId: string) => string
  send: (id: string) => string
  manage: (id: string) => string
  archive: (id: string) => string
  restore: (id: string) => string
  /** Null where a mock cannot be approved. */
  approval: (id: string) => string | null
  /** Null where a mock cannot be aimed at repositories. */
  targets: (id: string) => string | null
  /** The thread's event stream; empty until the thread is known. */
  readonly events: string
  /** The thread's page; empty until the thread is known. */
  readonly threadLink: string
  /** The list the mock is in; null where there is none. */
  listLink: string | null
  /** Where to go back to from a mock that is not there; null where that is not known without the mock. */
  notFoundLink: string | null
  /** The project whose approvals inbox holds a held send; null for the global inbox. */
  inboxSlug: string | null
  /** The permission key a held send answers with. */
  sendApprovalKey: string
  features: MockApiFeatures
}

/** Every route of one mock, under the path of its mocks collection. */
const mockPaths = (collection: (id: string) => string) => ({
  mock: collection,
  content: (id: string, version: number) => `${collection(id)}${apiPath`/versions/${version}/content`}`,
  comments: (id: string) => `${collection(id)}/comments`,
  comment: (id: string, commentId: string) => `${collection(id)}${apiPath`/comments/${commentId}`}`,
  send: (id: string) => `${collection(id)}/comments/send`,
  manage: collection,
  archive: (id: string) => `${collection(id)}/archive`,
  restore: (id: string) => `${collection(id)}/restore`,
})

/** `threadId` may be a reader, for a page that learns the thread from the mock it loads. */
export function projectMockApi(slug: string, threadId: string | (() => string | null)): MockApi {
  const collection = (id: string): string => apiPath`/projects/${slug}/mocks/${id}`
  const thread = typeof threadId === 'function' ? threadId : () => threadId
  return {
    kind: 'project',
    ...mockPaths(collection),
    approval: id => `${collection(id)}/approval`,
    targets: id => `${collection(id)}/targets`,
    get events() {
      const id = thread()
      return id ? apiPath`/api/projects/${slug}/threads/${id}/events` : ''
    },
    get threadLink() {
      const id = thread()
      return id ? apiPath`/${slug}/threads/${id}` : ''
    },
    listLink: apiPath`/${slug}/mocks`,
    notFoundLink: null,
    inboxSlug: slug,
    sendApprovalKey: 'thread.message.send',
    features: { approval: true, targets: true, publishHint: true },
  }
}

export function workspaceMockApi(threadId: string): MockApi {
  return {
    kind: 'workspace',
    ...mockPaths(id => apiPath`/threads/${threadId}/mocks/${id}`),
    approval: () => null,
    targets: () => null,
    events: apiPath`/api/threads/${threadId}/events`,
    threadLink: apiPath`/threads/${threadId}`,
    listLink: null,
    notFoundLink: apiPath`/threads/${threadId}`,
    inboxSlug: null,
    sendApprovalKey: 'thread.workspace.message.send',
    features: { approval: false, targets: false, publishHint: false },
  }
}
