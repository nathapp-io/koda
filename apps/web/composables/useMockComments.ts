/**
 * The comments of one mock and every write on them. Nothing is changed locally: each write is followed
 * by a fresh read, so a refused one leaves the list as the server has it.
 */
import { ref, shallowRef, type Ref, type ShallowRef } from 'vue'
import { extractApiError, extractErrorStatus } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval, type ApprovalRequestSummary } from '~/lib/approval-requests'
import { unsentMine, unsentOf } from '~/lib/mock-comment-view'
import type { MockAnchor, MockCommentDto } from '~/lib/mock-comment-types'

export type WriteResult = { ok: true } | { ok: false; error: string }

export type SendOutcome =
  | { kind: 'sent'; n: number }
  /** The message died before the comments were marked: nothing reached the agent. */
  | { kind: 'undelivered' }
  | { kind: 'held'; requestId: string }
  | { kind: 'nothing' }
  | { kind: 'refused'; error: string }

export interface NewMockComment {
  version: number
  body: string
  anchor: MockAnchor | null
}

export interface MockComments {
  comments: ShallowRef<MockCommentDto[]>
  state: Ref<'loading' | 'ready' | 'error'>
  load: () => Promise<void>
  create: (input: NewMockComment) => Promise<WriteResult>
  reply: (parentId: string, body: string) => Promise<WriteResult>
  edit: (id: string, body: string) => Promise<WriteResult>
  remove: (id: string) => Promise<WriteResult>
  setResolved: (id: string, resolved: boolean) => Promise<WriteResult>
  send: (options?: MockSendOptions) => Promise<SendOutcome>
}

/** `mine` sends only the caller's own comments; `userId` says whose those are. */
export interface MockSendOptions {
  mine: boolean
  userId: string | null
}

export function useMockComments(slug: string, mockId: string): MockComments {
  const { $api } = useApi()
  const { t } = useI18n()
  const path = apiPath`/projects/${slug}/mocks/${mockId}/comments`
  const comments = shallowRef<MockCommentDto[]>([])
  const state = ref<'loading' | 'ready' | 'error'>('loading')
  // Only the newest read may change the list.
  let seq = 0

  const load = async (): Promise<void> => {
    const mine = ++seq
    try {
      const loaded = await $api.get<MockCommentDto[]>(path)
      if (mine !== seq) return
      comments.value = loaded
      state.value = 'ready'
    } catch {
      // A failed re-read keeps what is on screen.
      if (mine === seq && state.value !== 'ready') state.value = 'error'
    }
  }

  const write = async (call: () => Promise<unknown>): Promise<WriteResult> => {
    try {
      await call()
    } catch (error) {
      return { ok: false, error: extractApiError(error) }
    }
    await load()
    return { ok: true }
  }

  const send = async (options?: MockSendOptions): Promise<SendOutcome> => {
    const mine = options?.mine === true
    try {
      const answer = await $api.post<{ sent: number } | ApprovalRequestSummary>(`${path}/send`, mine ? { mine } : {})
      // The send is a thread message, so it is held under that route's key.
      if (pendingApproval(answer, 'thread.message.send')) {
        // The covered comments now say `pendingSend`.
        await load()
        return { kind: 'held', requestId: answer.id }
      }
      await load()
      return answer.sent > 0 ? { kind: 'sent', n: answer.sent } : { kind: 'undelivered' }
    } catch (error) {
      await load()
      // Every send refusal is a 409 with a localized message; "nothing to send" is the one that leaves nothing unsent
      // of what was asked for.
      const left = mine ? unsentMine(comments.value, options.userId) : unsentOf(comments.value)
      if (extractErrorStatus(error) === 409 && left.length === 0) return { kind: 'nothing' }
      return { kind: 'refused', error: extractApiError(error) }
    }
  }

  return {
    comments,
    state,
    load,
    create: ({ version, body, anchor }) =>
      write(() => $api.post(path, { version, body, ...(anchor ? { anchor } : {}) })),
    reply: (parentId, body) => {
      const parent = comments.value.find(entry => entry.id === parentId)
      if (!parent) return Promise.resolve({ ok: false, error: t('fleet.mocks.comments.notFound') })
      return write(() => $api.post(path, { version: parent.version, body, parentId }))
    },
    edit: (id, body) => write(() => $api.patch(`${path}/${encodeURIComponent(id)}`, { body })),
    remove: id => write(() => $api.delete(`${path}/${encodeURIComponent(id)}`)),
    setResolved: (id, resolved) =>
      write(() => $api.put(`${path}/${encodeURIComponent(id)}/resolved`, { resolved })),
    send,
  }
}
