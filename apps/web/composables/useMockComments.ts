/**
 * The comments of one mock and every write on them. Nothing is changed locally: each write is followed
 * by a fresh read, so a refused one leaves the list as the server has it.
 */
import { ref, shallowRef, type Ref, type ShallowRef } from 'vue'
import { extractApiError, extractErrorStatus } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval, type ApprovalRequestSummary } from '~/lib/approval-requests'
import { unsentOf } from '~/lib/mock-comment-view'
import type { MockAnchor, MockCommentDto } from '~/lib/mock-comment-types'

/** `id` is the comment a create or a reply made. */
export type WriteResult = { ok: true; id?: string } | { ok: false; error: string }

export type SendOutcome =
  /** The message was delivered. `changed` comments it carried were edited meanwhile and are still unsent. */
  | { kind: 'sent'; n: number; changed: number }
  /** The message died before the comments were marked: nothing reached the agent. */
  | { kind: 'undelivered' }
  /** `unread`: the list could not be read afterwards, so it does not show what the request covers. */
  | { kind: 'held'; requestId: string; unread?: true }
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

/** `mine` sends only the caller's own comments; which those are is the API's to decide. */
export interface MockSendOptions {
  mine: boolean
}

export function useMockComments(slug: string, mockId: string): MockComments {
  const { $api } = useApi()
  const { t } = useI18n()
  const path = apiPath`/projects/${slug}/mocks/${mockId}/comments`
  const comments = shallowRef<MockCommentDto[]>([])
  const state = ref<'loading' | 'ready' | 'error'>('loading')
  // Only the newest read may change the list.
  let seq = 0
  let newest: Promise<boolean> = Promise.resolve(true)

  /** Whether the list now shows what the server had. */
  const read = async (mine: number): Promise<boolean> => {
    try {
      const loaded = await $api.get<MockCommentDto[]>(path)
      // An overtaken read ends with the newer one, so whoever awaits it sees a current list.
      if (mine !== seq) return newest
      comments.value = loaded
      state.value = 'ready'
      return true
    } catch {
      if (mine !== seq) return newest
      // A failed re-read keeps what is on screen.
      if (state.value !== 'ready') state.value = 'error'
      return false
    }
  }

  const reload = (): Promise<boolean> => {
    newest = read(++seq)
    return newest
  }

  const load = async (): Promise<void> => {
    await reload()
  }

  const write = async (call: () => Promise<unknown>): Promise<WriteResult> => {
    let answer: unknown
    try {
      answer = await call()
    } catch (error) {
      return { ok: false, error: extractApiError(error) }
    }
    await load()
    const id = (answer as { id?: unknown } | null | undefined)?.id
    return typeof id === 'string' ? { ok: true, id } : { ok: true }
  }

  const send = async (options?: MockSendOptions): Promise<SendOutcome> => {
    const mine = options?.mine === true
    try {
      const answer = await $api.post<{ sent: number; changed?: number; messageId: string | null } | ApprovalRequestSummary>(
        `${path}/send`, mine ? { mine } : {})
      // The send is a thread message, so it is held under that route's key.
      if (pendingApproval(answer, 'thread.message.send')) {
        // The covered comments now say `pendingSend`.
        const listed = await reload()
        return { kind: 'held', requestId: answer.id, ...(listed ? {} : { unread: true as const }) }
      }
      await load()
      // Only a send of one's own answers with no message: it found nothing to send.
      if (answer.messageId === null) return { kind: 'nothing' }
      const changed = answer.changed ?? 0
      return answer.sent > 0 || changed > 0 ? { kind: 'sent', n: answer.sent, changed } : { kind: 'undelivered' }
    } catch (error) {
      await load()
      // Every send refusal is a 409 with a localized message; for a send of everything, "nothing to send" is the one
      // that leaves nothing unsent. A send of one's own is never refused for that.
      if (!mine && extractErrorStatus(error) === 409 && unsentOf(comments.value).length === 0) return { kind: 'nothing' }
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
