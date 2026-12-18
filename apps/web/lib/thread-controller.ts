/**
 * Fleet S5a §4 (US-003): the thread page's stateful controller.
 *
 * Holds the page's state (thread, messages, live) and drives the events stream, the polling
 * fallback, optimistic sends and the action routes. Framework-free apart from Vue `ref`s: every
 * dependency (API client, stream opener, timers, clock) is injected, so unit tests drive it with
 * fakes — `useThread` wires the production deps. No business rules are re-implemented here: a send
 * refusal is read off the reloaded thread (`sendRefusal`), never parsed from a 409 message string.
 */
import { ref, type Ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { extractErrorStatus, isUnavailableError } from '~/composables/useApi'
import { backoffMs } from '~/lib/project-event-stream'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import type { ThreadEventHandlers } from '~/lib/thread-event-stream'
import type { ThreadHandoffBody } from '~/lib/thread-handoff-form'
import type { ChatMessageDto, ThreadApprovalDecision, ThreadDetailDto, ThreadMode, ThreadWebTrust } from '~/lib/thread-types'
import { applyDelta, hasQueuedInput, isTurnRunning, mergeMessages, newClientMessageId, refetchAfterSeq } from '~/lib/thread-view'

/** Messages per GET page (the API page size); a shorter page ends the load loop. */
export const MESSAGES_PAGE_SIZE = 200
/** At most this many full pages are fetched in one load, bounding a pathological thread. */
export const MAX_PAGES = 50
/** Cadence of the polling fallback and of a closing-retry send. */
export const POLL_INTERVAL_MS = 2000
/** A send refused with 'closing' retries for this long since the first attempt, then gives up. */
export const CLOSING_RETRY_WINDOW_MS = 15000

/** The subset of `$api` the controller uses. */
export interface ThreadApi {
  get: <T = unknown>(path: string, options?: Record<string, unknown>) => Promise<T>
  post: <T = unknown>(path: string, body?: Record<string, unknown>, options?: Record<string, unknown>) => Promise<T>
  patch: <T = unknown>(path: string, body?: Record<string, unknown>, options?: Record<string, unknown>) => Promise<T>
}

export interface ThreadControllerDeps {
  api: ThreadApi
  /** The project of a project thread (fleet S5a); a WORKSPACE thread has none and passes `threadPath`. */
  slug?: string
  threadId: string
  /** Replaces the project path built from `slug`: `/threads/<id>` for a WORKSPACE thread (S5b 1d). */
  threadPath?: string
  openStream: (handlers: ThreadEventHandlers) => { close: () => void }
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  now: () => number
}

export interface ThreadActionResult {
  /** The runner decision was accepted, but its follow-up detail read failed. */
  refreshFailed?: boolean
  /**
   * Branch fix B4: the standalone PUBLISH job `publish` dispatched, or null when the route steered the publish into a
   * live session (or named no job). The approval bar waits for that job to finish before dispatching the next one.
   */
  publishJobId?: string | null
  ok: boolean
  /** Present exactly when `ok` is false; the page toasts `extractApiError(error)`. */
  error?: unknown
  /**
   * US-001: the send waits for this approval request and wrote nothing yet. Neither an executed success
   * nor a transport failure, so the page words it and the composer keeps its draft.
   */
  pendingApproval?: string
}

/**
 * The pending message a send holds before the POST answers (thread-images US-014).
 *
 * `images` is `[]` and nothing else: the ids the client posted are not the images the server stored (they carry
 * dimensions and an expiry), so the echo names none rather than an invented shape. The field lands on the shared
 * `ChatMessageDto` with the read side that renders it (US-015); the intersection keeps this module typed until then.
 */
type OptimisticMessageDto = ChatMessageDto & { images: [] }

export interface ThreadController {
  thread: Ref<ThreadDetailDto | null>
  messages: Ref<ChatMessageDto[]>
  live: Ref<boolean>
  load: () => Promise<void>
  start: () => void
  stop: () => void
  /** thread-images US-014: the images the message carries, in send order; omitted for a text-only send. */
  send: (text: string, imageIds?: string[]) => Promise<ThreadActionResult>
  /**
   * thread-steer US-007: take back one message that waits for the running turn to end. The scope-aware path means a
   * WORKSPACE thread discards over `/threads/:id/messages/:messageId/discard` all the same.
   */
  discardMessage: (messageId: string) => Promise<ThreadActionResult>
  stopHolder: (id: string, jobId: string, turnId: string) => Promise<ThreadActionResult>
  stopTurn: () => Promise<ThreadActionResult>
  endSession: () => Promise<ThreadActionResult>
  /**
   * pr-commands US-017: move the thread off its unavailable runner, on the same scope-aware path as the other actions
   * (`/threads/:id/move` for a WORKSPACE thread). The route is approval-gated on `thread.end-session`, so a held move
   * answers the approval request and moves nothing.
   */
  move: () => Promise<ThreadActionResult>
  answer: (requestId: string, text: string) => Promise<ThreadActionResult>
  /**
   * Change the thread's execution profile (thread-agents-modes US-005). REPO threads only: a PROJECT or WORKSPACE
   * thread is always `read` and has no mode route.
   */
  changeMode: (mode: ThreadMode) => Promise<ThreadActionResult>
  /** Decide one pending session approval (US-008): Approve is `allow`, Deny is `deny`. */
  decideApproval: (requestId: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust) => Promise<ThreadActionResult>
  raiseCap: (maxCostUsd: number) => Promise<ThreadActionResult>
  /**
   * worktree-cleanup US-009: `force` is the caller's explicit "Archive anyway" — the route refuses with 409
   * `threads.archiveUnpublished` while a worktree holds unpublished work, and only `{ force: true }` lets it through.
   * A false `force` keeps the ordinary confirmation's empty body.
   */
  archive: (force: boolean) => Promise<ThreadActionResult>
  /**
   * thread-grow-in-place US-014: Publish, Discard, Plan and Run address one worktree by its repository (the FleetRepo
   * id the row posted), never by the ThreadWorktree row id. A thread can hold several worktrees, so the API needs to
   * know which one the person acted on.
   */
  publish: (repoId: string, openPr?: boolean) => Promise<ThreadActionResult>
  discard: (repoId: string) => Promise<ThreadActionResult>
  plan: (repoId: string, body: ThreadHandoffBody) => Promise<ThreadActionResult>
  run: (repoId: string, body: ThreadHandoffBody) => Promise<ThreadActionResult>
  /** Re-GET the thread; false means the read was invalidated and no snapshot was committed. */
  reloadThread: () => Promise<boolean | void>
}

/** The API envelope `ret` as a number, when the error carries one (ApiError); undefined otherwise. */
function errorCode(err: unknown): number | undefined {
  if (err === null || typeof err !== 'object') return undefined
  const code = (err as { code?: unknown }).code
  return typeof code === 'number' ? code : undefined
}

/**
 * worktree-cleanup US-009: the archive route's one refusal — a 409 (`ret` 409 over HTTP 409) for a thread whose
 * worktree still holds unpublished work. It is read off the structured code, never the message text; the page
 * answers it by reloading the detail and offering the "Archive anyway" confirmation again.
 */
export function isArchiveConflict(error: unknown): boolean {
  return errorCode(error) === 409 || extractErrorStatus(error) === 409
}

/**
 * Branch fix B4: the standalone PUBLISH job the publish route dispatched (`{ jobId }`), so the approval bar can wait
 * for that very job's outcome and for it to cease being the thread's active job. The route answers `jobId: null`
 * when it steered the publish into a live session, and an answer carrying none is the same to the bar.
 */
function dispatchedPublishJobId(answer: unknown): string | null {
  const jobId = (answer as { jobId?: unknown } | null)?.jobId
  return typeof jobId === 'string' && jobId.length > 0 ? jobId : null
}

export function createThreadController(deps: ThreadControllerDeps): ThreadController {
  const thread = ref<ThreadDetailDto | null>(null)
  const messages = ref<ChatMessageDto[]>([])
  const live = ref(false)

  // A WORKSPACE thread is not project-scoped: `threadPath` is the whole path then, and `slug` is
  // never read. `apiPath` still refuses an empty segment, so a caller that passes neither fails
  // loudly instead of requesting `/projects//threads/<id>`.
  const threadPath = deps.threadPath ?? apiPath`/projects/${deps.slug ?? ''}/threads/${deps.threadId}`
  const messagesPath = `${threadPath}/messages`
  /**
   * thread-steer (branch fix B4): the send key each discard route is gated on. A project thread discards under
   * `thread.message.send`; a WORKSPACE thread names the global `thread.workspace.message.send`. The routes answer the
   * approval summary instead of the result when the engine holds the write, and the key is how that answer is told
   * apart from a 202 that really did the work.
   */
  const discardPermissionKey = deps.threadPath === undefined ? 'thread.message.send' : 'thread.workspace.message.send'

  let stream: { close: () => void } | null = null
  let pollTimer: unknown = null
  let retryTimer: unknown = null
  let started = false

  // A request may settle out of order. Only a successful snapshot supersedes an earlier read.
  let detailReadSeq = 0
  let committedDetailSeq = 0
  let transcriptRevision = 0
  // Incremental refreshes and full transcript pages can cover different messages.
  const committedMessageReads = new Map<string, number>()
  const lastTextDelta = new Map<string, number>()
  let lastDeltaAt = 0
  let textRepairFailures = 0
  let textRepairTimer: unknown = null
  let repairingText = false
  let epoch = 0

  const messagesPage = (afterSeq: number, limit = MESSAGES_PAGE_SIZE) => ({ query: { afterSeq: String(afterSeq), limit: String(limit) } })

  /**
   * US-002 (finding 11): a read the page is not awaiting. Its rejection is handled here instead of escaping
   * as an unhandled rejection — the transcript keeps the state it had, the polling fallback covers a turn
   * that is still running, and the next ready frame (a reconnect) catches the page up again.
   */
  const inBackground = (run: () => Promise<unknown>): void => {
    void run().catch(() => undefined)
  }

  const reloadThread = async (): Promise<boolean> => {
    const session = epoch
    const readSeq = ++detailReadSeq
    const next = await deps.api.get<ThreadDetailDto>(threadPath)
    if (session !== epoch || readSeq < committedDetailSeq) return false
    committedDetailSeq = readSeq
    thread.value = next
    return true
  }

  // Text events have no offsets: even a GET that finished before a delta arrived can already
  // include it. Once streaming quiets, confirm only rows that still carry unverified deltas.
  const scheduleTextRepair = (): void => {
    if (lastTextDelta.size === 0) {
      if (textRepairTimer !== null) deps.clearTimer(textRepairTimer)
      textRepairTimer = null
      textRepairFailures = 0
    } else if (textRepairTimer === null && !repairingText) {
      textRepairTimer = deps.setTimer(repairText, backoffMs(textRepairFailures + 1))
    }
  }

  const repairText = (): void => {
    const untilQuiet = lastDeltaAt + POLL_INTERVAL_MS - deps.now()
    if (untilQuiet > 0) {
      textRepairTimer = deps.setTimer(repairText, untilQuiet)
      return
    }
    textRepairTimer = null
    const session = epoch
    repairingText = true
    inBackground(async () => {
      let failed = false
      const rows = messages.value.filter(row => lastTextDelta.has(row.id))
      try {
        for (const row of rows) {
          if (session !== epoch) return
          if (!lastTextDelta.has(row.id)) continue
          try {
            const items = await readMessages(row.seq - 1, 1)
            if (session === epoch && items[0]?.id !== row.id) lastTextDelta.delete(row.id)
          } catch (error) {
            if (session !== epoch) return
            const status = extractErrorStatus(error) ?? errorCode(error)
            if (isUnavailableError(error) || (status === 401 || status === 400)) lastTextDelta.delete(row.id)
            else failed = true
          }
        }
      } finally {
        if (session === epoch) {
          repairingText = false
          textRepairFailures = failed ? textRepairFailures + 1 : 0
          scheduleTextRepair()
        }
      }
    })
  }

  /** Only a newer snapshot of the same row supersedes it. Deltas protect text alone. */
  const readMessages = async (afterSeq: number, limit = MESSAGES_PAGE_SIZE): Promise<ChatMessageDto[]> => {
    const session = epoch
    const readSeq = ++transcriptRevision
    const { items } = await deps.api.get<{ items: ChatMessageDto[] }>(messagesPath, messagesPage(afterSeq, limit))
    if (session !== epoch) return []

    const staleIds = new Set<string>()
    const liveTextIds = new Set<string>()
    for (const item of items) {
      if ((committedMessageReads.get(item.id) ?? 0) > readSeq) {
        staleIds.add(item.id)
        continue
      }
      committedMessageReads.set(item.id, readSeq)
      if (item.status === 'streaming' && (lastTextDelta.get(item.id) ?? 0) > readSeq) liveTextIds.add(item.id)
      else lastTextDelta.delete(item.id)
    }
    messages.value = mergeMessages(messages.value, items, { staleIds, liveTextIds })
    scheduleTextRepair()
    return items
  }

  /**
   * Branch fix B2: a `message` event names one row, and that row can sit at or below the refresh cursor — the notes a
   * turn's expansion reported (`inputExpansion`) land on the person's own message, which the runner completed before
   * the expansion answered. `refetchAfterSeq` never carries it, so the named row is re-read on its own from its
   * sequence, through the same merge every other read uses (a delta that arrived meanwhile still wins).
   */
  const readNamedMessage = async (messageId: string, afterSeq: number): Promise<void> => {
    const row = messages.value.find(message => message.id === messageId)
    // Only a held row at or below the cursor needs the extra read: anything newer is already in the tail read.
    if (row === undefined || row.seq > afterSeq) return
    await readMessages(row.seq - 1, 1)
  }

  const refreshMessages = async (namedMessageId?: string): Promise<void> => {
    const session = epoch
    const afterSeq = refetchAfterSeq(messages.value)
    await readMessages(afterSeq)
    if (session !== epoch) return
    if (namedMessageId !== undefined) await readNamedMessage(namedMessageId, afterSeq)
    if (session === epoch) syncPolling()
  }

  /** Reload the detail and up to MAX_PAGES transcript pages from sequence zero. */
  const load = async (): Promise<void> => {
    const session = epoch
    await reloadThread()
    let afterSeq = 0
    for (let page = 0; page < MAX_PAGES && session === epoch; page += 1) {
      const items = await readMessages(afterSeq)
      if (items.length < MESSAGES_PAGE_SIZE) break
      afterSeq = Math.max(...items.map(item => item.seq))
    }
    if (session === epoch) syncPolling()
  }

  const armPoll = (): void => {
    pollTimer = deps.setTimer(pollOnce, POLL_INTERVAL_MS)
  }

  /**
   * thread-steer US-007: a turn is open while a message is in flight — or while the thread holds queued input
   * (`steering` / `waiting`), which the thread still owes a turn to. Both halves drive the polling fallback and the
   * `thread`-event refetch: the page must keep up while a person waits for their queued message to run.
   */
  const turnOpen = (): boolean => isTurnRunning(messages.value) || hasQueuedInput(messages.value)

  const pollOnce = (): void => {
    pollTimer = null
    if (!started || live.value || !turnOpen()) return
    inBackground(refreshMessages)
    inBackground(reloadThread)
    armPoll()
  }

  const stopPolling = (): void => {
    if (pollTimer !== null) {
      deps.clearTimer(pollTimer)
      pollTimer = null
    }
  }

  /**
   * The polling fallback: while `live` is false and a turn is open, poll every `POLL_INTERVAL_MS`; stop as soon as
   * either condition ends.
   */
  const syncPolling = (): void => {
    if (!started || live.value || !turnOpen()) {
      stopPolling()
      return
    }
    if (pollTimer === null) armPoll()
  }

  const handlers: ThreadEventHandlers = {
    onDelta: (event) => {
      if (event.type !== 'delta') return
      const next = applyDelta(messages.value, event.messageId, event.text)
      if (next === null) {
        // A delta for a message we do not hold: the load raced the stream, refetch the gap.
        inBackground(refreshMessages)
      } else if (next !== messages.value) {
        lastTextDelta.set(event.messageId, ++transcriptRevision)
        lastDeltaAt = deps.now()
        messages.value = next
        scheduleTextRepair()
      }
    },
    onMessage: (event) => {
      // Branch fix B2: the event names the row it changed; a row the cursor already passed (an expansion's notes on an
      // already-completed message) is re-read by that id, so the page shows the notes without a full reload.
      if (event.type !== 'message') return
      inBackground(() => refreshMessages(event.messageId))
    },
    onQuestion: () => {
      inBackground(reloadThread)
    },
    onThread: () => {
      inBackground(reloadThread)
      // A thread event can mean the session or its job ended (#264), so a running turn also refetches
      // its messages; the refetch cursor starts at the first in-flight or queued message.
      // thread-steer US-007: a `steering`/`waiting` message can become the next turn from here, so it counts too.
      if (turnOpen()) inBackground(refreshMessages)
    },
    onResync: () => {
      // US-002: the stream asks for this at every connection's ready frame, so the page collects what it
      // missed between its load and its subscription.
      inBackground(recover)
    },
    onLiveChange: (liveNow) => {
      live.value = liveNow
      syncPolling()
    },
  }

  /**
   * Ensure the page's live machinery: one stream, and the polling fallback while a turn runs without a
   * live stream. Idempotent — the catch-up asks again on a page that is already subscribed.
   */
  const start = (): void => {
    started = true
    if (stream === null) stream = deps.openStream(handlers)
    syncPolling()
  }

  const stop = (): void => {
    started = false
    // A read still in flight finishes after this: its completion must not resume what the teardown closed.
    epoch += 1
    lastTextDelta.clear()
    repairingText = false
    scheduleTextRepair()
    stream?.close()
    stream = null
    stopPolling()
    if (retryTimer !== null) {
      deps.clearTimer(retryTimer)
      retryTimer = null
    }
  }

  /**
   * US-002 (finding 11): the catch-up a ready frame asks for. It reloads the thread detail and the
   * transcript — the two things a completion published between the page's GET and its subscription would
   * leave stale — and then confirms the live machinery is in place. A controller torn down while the read
   * was held stays torn down: nothing reopens its stream or restarts its poll after `stop()`.
   */
  const recover = async (): Promise<void> => {
    const session = epoch
    await load()
    if (session !== epoch) return
    start()
  }

  /** Arm a send-retry through the injected timer; the retry continues once it fires. `stop()` clears it. */
  const wait = (ms: number): Promise<void> => new Promise((resolve) => {
    retryTimer = deps.setTimer(() => { retryTimer = null; resolve() }, ms)
  })

  const dropOptimistic = (cid: string): void => {
    messages.value = messages.value.filter(message => message.id !== `local:${cid}`)
  }

  /**
   * Send with an optimistic echo: `local:<cid>` is held as pending before the POST, replaced by the
   * server message on success. A 409 reloads the thread; while it answers `closing` (and under
   * `CLOSING_RETRY_WINDOW_MS` since the first attempt) the same `clientMessageId` is retried after
   * `POLL_INTERVAL_MS`, otherwise the echo is dropped and `{ ok: false, error }` resolved.
   *
   * US-001: the route is approval-gated, so a 202 answer carries `ApprovalRequestSummary` instead of the
   * message. Nothing was written, so the echo goes and the send resolves `{ ok: false, pendingApproval }`
   * — the caller shows the request id and keeps the draft.
   *
   * thread-images US-014: `imageIds` are the caller's uploaded, unattached images, in send order. The body carries
   * them only when there is at least one, so a text-only send keeps the body it always sent. The ids are snapshotted
   * with the text and the client message id before any await, and the one body is reused by every closing retry, so a
   * retried send names the same images as the first attempt.
   */
  const send = async (text: string, imageIds: string[] = []): Promise<ThreadActionResult> => {
    const cid = newClientMessageId()
    const submittedIds = [...imageIds]
    const body = { text, clientMessageId: cid, ...(submittedIds.length > 0 ? { imageIds: submittedIds } : {}) }
    const echo: OptimisticMessageDto = {
      id: `local:${cid}`,
      seq: 0,
      jobId: null,
      turnId: null,
      role: 'user',
      authorUserId: null,
      clientMessageId: cid,
      content: text,
      toolSummary: null,
      status: 'pending',
      errorReason: null,
      usage: null,
      costUsd: null,
      costSource: null,
      createdAt: new Date(deps.now()).toISOString(),
      // US-014: the ids are the client's; the stored images (dimensions, expiry) are the server's answer.
      images: [],
    }
    messages.value = [...messages.value, echo]
    syncPolling()
    const firstAttemptAt = deps.now()
    for (;;) {
      try {
        const answer = await deps.api.post<{ message: ChatMessageDto } | ApprovalRequestSummary>(messagesPath, body)
        if (pendingApproval(answer, 'thread.message.send')) {
          dropOptimistic(cid)
          syncPolling()
          return { ok: false, pendingApproval: answer.id }
        }
        const { message } = answer
        // A GET may have already replaced the echo and observed the runner consume it.
        if (!committedMessageReads.has(message.id)) messages.value = mergeMessages(messages.value, [message])
        syncPolling()
        return { ok: true }
      } catch (error: unknown) {
        if (errorCode(error) === 409) {
          try {
            await reloadThread()
          } catch {
            // The refusal could not be read off the thread: give up this send rather than leak the
            // optimistic echo or reject out of send().
            dropOptimistic(cid)
            return { ok: false, error }
          }
          if (thread.value?.sendRefusal === 'closing' && deps.now() - firstAttemptAt < CLOSING_RETRY_WINDOW_MS) {
            await wait(POLL_INTERVAL_MS)
            // The controller was stopped while the retry was armed: never POST after unmount.
            if (!started) {
              dropOptimistic(cid)
              return { ok: false }
            }
            continue
          }
        }
        dropOptimistic(cid)
        return { ok: false, error }
      }
    }
  }

  /**
   * POST an action; reload the thread on success, resolve `{ ok: false, error }` on failure. W-M1: a route whose key
   * is approval-gated passes it as `heldKey`, and a 202 summary for that key resolves `{ ok: false, pendingApproval }`
   * without reloading — nothing ran, so the page names the request instead of reporting success.
   */
  const postAction = async (path: string, body?: Record<string, unknown>, heldKey?: string): Promise<ThreadActionResult> => {
    try {
      const answer = await deps.api.post(path, body ?? {})
      if (heldKey !== undefined && pendingApproval(answer, heldKey)) return { ok: false, pendingApproval: answer.id }
      await reloadThread()
      return { ok: true }
    } catch (error: unknown) {
      return { ok: false, error }
    }
  }

  /**
   * US-007: the confirmed stop of one queue holder. A project holder is read and stopped under the page's project;
   * a WORKSPACE holder (`threadPath`, no slug) under its own `/threads/:id`, which is the same route the API's
   * workspace stop answers. Either way the holder's job must still be the expected one and RUNNING — a stop against a
   * session that already ended would fence on a turn nobody is running — and the stop carries the expected job and
   * turn the API fences on. A controller with neither scope has no path to read, so it refuses.
   */
  const stopHolder = async (id: string, jobId: string, turnId: string): Promise<ThreadActionResult> => {
    try {
      if (!deps.slug && deps.threadPath === undefined) return { ok: false }
      // branch fix B6: the holder read is fenced on the controller's epoch. A controller stopped (or restarted)
      // while that read was in flight answers `{ ok: false }` and posts nothing: the answer belongs to a page
      // that is gone, and the queued turn it was meant to free can already have started.
      const session = epoch
      const path = deps.slug ? apiPath`/projects/${deps.slug}/threads/${id}` : apiPath`/threads/${id}`
      const current = await deps.api.get<ThreadDetailDto>(path)
      if (session !== epoch) return { ok: false }
      if (current.activeJob?.id !== jobId || current.activeJob.state !== 'RUNNING') return { ok: false }
      const result = await deps.api.post(`${path}/stop?expectedJobId=${encodeURIComponent(jobId)}&expectedTurnId=${encodeURIComponent(turnId)}`, {})
      if (pendingApproval(result, 'thread.stop')) return { ok: false, pendingApproval: result.id }
      return { ok: true }
    } catch (error: unknown) {
      return { ok: false, error }
    }
  }

  const stopTurn = (): Promise<ThreadActionResult> => postAction(`${threadPath}/stop`)
  const endSession = (): Promise<ThreadActionResult> => postAction(`${threadPath}/end-session`)

  /**
   * pr-commands US-017: move the thread off an unavailable runner. The move ends the session, so the route takes the
   * same `thread.end-session` key as End session and is approval-gated: a held write answers HTTP 202 with the
   * approval request and moves nothing, which `{ ok: false, pendingApproval }` reports so the page names the request
   * instead of reloading a thread that did not move. The scope-aware `threadPath` means a WORKSPACE thread moves over
   * `/threads/:id/move` with no change here.
   */
  const move = async (): Promise<ThreadActionResult> => {
    try {
      const answer = await deps.api.post<Record<string, never> | ApprovalRequestSummary>(`${threadPath}/move`, {})
      if (pendingApproval(answer, 'thread.end-session')) return { ok: false, pendingApproval: answer.id }
      await reloadThread()
      return { ok: true }
    } catch (error: unknown) {
      return { ok: false, error }
    }
  }

  /**
   * thread-steer US-007: take back one message that waits for the running turn to end. The route hangs off the messages
   * route, so the same call covers a project thread and a WORKSPACE one (`threadPath` is the whole path then). A
   * success refreshes the transcript: the message is `discarded` now and no longer queued, and the thread's own state
   * (its send refusal among it) may have moved, so the detail is reloaded too.
   *
   * branch fix B4: the route is approval-gated, so a held write answers HTTP 202 with the approval request and nothing
   * is discarded — `{ ok: false, pendingApproval }` is that answer, and the page names the request.
   */
  const discardMessage = async (messageId: string): Promise<ThreadActionResult> => {
    try {
      const answer = await deps.api.post<{ message: ChatMessageDto } | ApprovalRequestSummary>(
        `${messagesPath}/${encodeURIComponent(messageId)}/discard`, {},
      )
      // branch fix B4: an approval-gated route answers the request for a held write, and nothing was discarded. The
      // page names that request instead of claiming the message went away.
      if (pendingApproval(answer, discardPermissionKey)) return { ok: false, pendingApproval: answer.id }
      await refreshMessages()
      await reloadThread()
      return { ok: true }
    } catch (error: unknown) {
      return { ok: false, error }
    }
  }
  const answer = (requestId: string, text: string): Promise<ThreadActionResult> =>
    postAction(`${threadPath}/answer`, { requestId, text })

  /**
   * The mode change is its own `PATCH`: the API writes a system message with the old and new mode and, when a session is
   * idle, queues one THREAD_CLOSE, so the reload picks the new mode and that note up together (US-005).
   */
  const changeMode = async (mode: ThreadMode): Promise<ThreadActionResult> => {
    try {
      await deps.api.patch(`${threadPath}/mode`, { mode })
      await reloadThread()
      return { ok: true }
    } catch (error: unknown) {
      return { ok: false, error }
    }
  }

  /**
   * One decision for one pending approval (US-008). The request id comes from the thread payload, so it is encoded into
   * its single path segment; the thread reload keeps the list honest if another viewer decided first.
   */
  const decideApproval = async (requestId: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust): Promise<ThreadActionResult> => {
    try {
      const answer = await deps.api.post(`${threadPath}/approvals/${encodeURIComponent(requestId)}`,
        webTrust === undefined ? { decision } : { decision, webTrust: { ...webTrust } })
      // A held write answers 202 with the approval request: nothing was queued to the runner.
      if (pendingApproval(answer, 'thread.answer')) return { ok: false, pendingApproval: answer.id }
    } catch (error) {
      return { ok: false, error }
    }
    // The command is already queued. A failed read must never turn it back into an unsent decision.
    try {
      await reloadThread()
      return { ok: true }
    } catch {
      return { ok: true, refreshFailed: true }
    }
  }

  const raiseCap = async (maxCostUsd: number): Promise<ThreadActionResult> => {
    try {
      await deps.api.patch(threadPath, { maxCostUsd })
      await reloadThread()
      return { ok: true }
    } catch (error: unknown) {
      return { ok: false, error }
    }
  }

  /**
   * worktree-cleanup US-009: the archive route refuses with 409 `threads.archiveUnpublished` while a worktree holds
   * unpublished work, so `force` is the "Archive anyway" confirmation. A false force sends the empty object the route
   * has always received (a WORKSPACE thread has no worktree to protect).
   */
  const archive = (force: boolean): Promise<ThreadActionResult> =>
    postAction(`${threadPath}/archive`, force ? { force: true } : {})

  /**
   * Fleet S5a handoff (US-002): Publish and Discard post the worktree's repository; Plan and Run post their form body
   * with it. thread-grow-in-place US-014: every one of the four carries `repoId` — the repository of the row the
   * person acted on — because the routes resolve their worktree from it (`threads.noWorktree` when it names none).
   *
   * Branch fix B4: publish is approval-gated, so a held publish answers the approval-request summary (202) instead
   * of dispatching a job; report it as `pendingApproval` exactly as send/discard do, so the approval bar stops
   * before dispatching the next repository.
   */
  const publish = async (repoId: string, openPr?: boolean): Promise<ThreadActionResult> => {
    try {
      const answer = await deps.api.post(`${threadPath}/publish`, openPr === true ? { repoId, openPr: true } : { repoId })
      if (pendingApproval(answer, 'thread.publish')) return { ok: false, pendingApproval: answer.id }
      await reloadThread()
      return { ok: true, publishJobId: dispatchedPublishJobId(answer) }
    } catch (error: unknown) {
      return { ok: false, error }
    }
  }
  const discard = (repoId: string): Promise<ThreadActionResult> => postAction(`${threadPath}/discard`, { repoId }, 'thread.discard')
  const plan = (repoId: string, body: ThreadHandoffBody): Promise<ThreadActionResult> =>
    postAction(`${threadPath}/plan`, { ...body, repoId }, 'thread.plan')
  const run = (repoId: string, body: ThreadHandoffBody): Promise<ThreadActionResult> =>
    postAction(`${threadPath}/run`, { ...body, repoId }, 'thread.run')

  return {
    thread,
    messages,
    live,
    load,
    start,
    stop,
    send,
    discardMessage,
    stopHolder,
    stopTurn,
    endSession,
    move,
    answer,
    changeMode,
    decideApproval,
    raiseCap,
    archive,
    publish,
    discard,
    plan,
    run,
    reloadThread,
  }
}