/**
 * Fleet S5a §4: pure display-state derivation for the thread page. No Vue imports;
 * every function returns new data and never mutates its inputs.
 */

import type { ChatMessageDto, ComposerReason, SessionLabel, ThreadDetailDto, ThreadDto, ToolSummaryEntry } from '~/lib/thread-types'
import { usd } from '~/lib/fleet-analytics-format'

const STREAMING = 'streaming'
const PENDING = 'pending'
const STEERING = 'steering'
const WAITING = 'waiting'
/** A message a turn is in flight on: the turn has not finished with it yet. */
const IN_FLIGHT: readonly string[] = [PENDING, STREAMING]
/**
 * thread-steer US-007: a message the thread holds for a turn that has not taken it — `steering` (handed to the running
 * turn, not yet consumed) or `waiting` (starts the next turn). A send never overtakes one of these, and the page keeps
 * itself fresh while one is held.
 */
const QUEUED_INPUT: readonly string[] = [STEERING, WAITING]
/** An optimistic entry: the local echo of a send, keyed by clientMessageId. */
const OPTIMISTIC_PREFIX = 'local:'

const isOptimistic = (message: ChatMessageDto): boolean => message.id.startsWith(OPTIMISTIC_PREFIX)

export interface TurnTiming {
  firstTextSeconds: number | null
  totalSeconds: number | null
}

function elapsedSeconds(start: string, end: string | null | undefined): number | null {
  if (end == null) return null
  const startMs = Date.parse(start)
  const endMs = Date.parse(end)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null
  return (endMs - startMs) / 1000
}

/** Derive the available turn durations from persisted message timestamps only. */
export function turnTiming(message: ChatMessageDto): TurnTiming | null {
  if (message.role !== 'assistant') return null
  const firstTextSeconds = elapsedSeconds(message.createdAt, message.firstTextAt)
  const totalSeconds = elapsedSeconds(message.createdAt, message.turnEndedAt)
  if (firstTextSeconds === null && totalSeconds === null) return null
  return { firstTextSeconds, totalSeconds }
}

/** Round to tenths below ten seconds and to whole seconds at ten or above. */
export function formatTurnSeconds(seconds: number): string {
  const tenth = Math.round(seconds * 10) / 10
  return tenth < 10 ? tenth.toFixed(1) : String(Math.round(seconds))
}

/** Derive the transcript's activity solely from pending user and latest assistant rows. */
export function turnActivity(messages: readonly ChatMessageDto[]): 'starting' | 'working' | null {
  if (messages.some(message => message.role === 'user' && message.status === PENDING)) return 'starting'
  const assistants = messages.filter(message => message.role === 'assistant')
  if (assistants.length === 0) return null
  const latest = assistants.reduce((a, b) => b.seq > a.seq ? b : a)
  return latest.status === STREAMING && latest.content.length === 0 ? 'working' : null
}

/** Append to a streaming message. A terminal row ignores late text, and an unknown id needs a GET. */
export function applyDelta<T extends readonly ChatMessageDto[]>(messages: T, messageId: string, text: string): T | ChatMessageDto[] | null {
  const index = messages.findIndex(message => message.id === messageId)
  if (index === -1) return null
  if (messages[index].status !== STREAMING) return messages
  return messages.map((message, i) => (i === index ? { ...message, content: message.content + text } : message))
}

/**
 * Union by `id`; `incoming` wins, except when a delta received during the read extends a streaming snapshot. Real messages sort ascending by
 * `seq`; an optimistic entry is dropped when `incoming` holds a message with its `clientMessageId`,
 * and remaining optimistic entries sort after every real message.
 *
 * For rows already covered by a newer snapshot, `staleIds` preserves that snapshot in its entirety.
 * A live text delta only changes content, so a server read can still supply new tool and usage metadata.
 */
export function mergeMessages(
  current: readonly ChatMessageDto[],
  incoming: readonly ChatMessageDto[],
  { staleIds, liveTextIds }: { staleIds?: ReadonlySet<string>; liveTextIds?: ReadonlySet<string> } = {},
): ChatMessageDto[] {
  const inComingClientIds = new Set(incoming.map(message => message.clientMessageId).filter((id): id is string => id !== null))
  const byId = new Map<string, ChatMessageDto>()
  for (const message of incoming) byId.set(message.id, message)
  for (const message of current) {
    const snapshot = byId.get(message.id)
    if (snapshot) {
      if (staleIds?.has(message.id)) byId.set(message.id, message)
      else if (liveTextIds?.has(message.id) && snapshot.status === STREAMING && message.status === STREAMING &&
          message.content.length > snapshot.content.length && message.content.startsWith(snapshot.content)) {
        byId.set(message.id, { ...snapshot, content: message.content })
      }
      continue
    }
    if (isOptimistic(message) && message.clientMessageId !== null && inComingClientIds.has(message.clientMessageId)) continue
    byId.set(message.id, message)
  }
  return [...byId.values()].sort((a, b) => {
    const aReal = !isOptimistic(a)
    const bReal = !isOptimistic(b)
    if (aReal !== bReal) return aReal ? -1 : 1
    return aReal ? a.seq - b.seq : 0
  })
}

/** `seq - 1` of the lowest-`seq` real message whose status is open (in flight or queued input), else the highest real `seq`, else 0. */
export function refetchAfterSeq(messages: readonly ChatMessageDto[]): number {
  const real = messages.filter(message => !isOptimistic(message))
  const open = real.filter(message => IN_FLIGHT.includes(message.status) || QUEUED_INPUT.includes(message.status))
  if (open.length > 0) return Math.min(...open.map(message => message.seq)) - 1
  if (real.length > 0) return Math.max(...real.map(message => message.seq))
  return 0
}

/** True while any message (real or optimistic) is pending or streaming. */
export function isTurnRunning(messages: readonly ChatMessageDto[]): boolean {
  return messages.some(message => IN_FLIGHT.includes(message.status))
}

/**
 * thread-steer US-007: true while a message is `steering` or `waiting` — queued input the thread has not opened a turn
 * on yet. The page treats it as an open turn: it keeps refreshing, and handoff and publish stay busy.
 */
export function hasQueuedInput(messages: readonly ChatMessageDto[]): boolean {
  return messages.some(message => QUEUED_INPUT.includes(message.status))
}

/** thread-steer US-007: true while a message waits for the running turn to end (a later send runs after it). */
export function hasWaitingMessage(messages: readonly ChatMessageDto[]): boolean {
  return messages.some(message => message.status === WAITING)
}

/**
 * branch fix B5: who may take one waiting message back (the API's discard route).
 *
 * The route is the send key at its discard variant, and the repository re-checks the message's own author under the
 * send's locks: the any-row grant (`thread.message.send` / `thread.workspace.message.send`) may discard anybody's
 * message, while an own-row grant (`… .own`) reaches only the messages the caller wrote. A page therefore resolves the
 * caller's two grants — from `useProjectPermissions` / `useGlobalPermissions`, which fail closed while the keys are
 * unknown — and this decides per row, so a reader without the key and a non-author never see the control.
 */
export interface DiscardAuthority {
  /** The signed-in user's id, or null while the session is unknown. */
  userId: string | null
  /** The caller holds the scope's send key for every row (the any-row grant). */
  anyRow: boolean
  /** The caller holds the scope's send key for its own rows (`key` or `key.own`). */
  ownRow: boolean
}

export function canDiscardMessage(
  message: Pick<ChatMessageDto, 'status' | 'authorUserId'>,
  authority: DiscardAuthority,
): boolean {
  if (message.status !== WAITING) return false
  if (authority.anyRow) return true
  return authority.ownRow && authority.userId !== null && message.authorUserId === authority.userId
}

/** The session chip label: the active job state first, then the folded session, then none. */
export function sessionLabel(thread: ThreadDto): SessionLabel {
  const state = thread.activeJob?.state
  if (state === 'QUEUED' || state === 'ASSIGNED') return 'starting'
  if (state === 'UPLOADING') return 'closing'
  if (state === 'RUNNING') return 'live'
  if (thread.session?.state === 'failed') return 'failed'
  if (thread.session) return 'closed'
  return 'none'
}

export interface ComposerViewer {
  canSend: boolean
}

/**
 * Derive the composer state from resolved scope-specific send access, then preserve the server refusal. The API remains
 * authoritative for every send attempt.
 *
 * thread-steer US-007: a running turn no longer blocks the send locally — the API stores the message as `steering` (the
 * turn takes it) or `waiting` (the next turn starts with it), so the only local block left is the viewer's permission.
 */
export function composerState(
  thread: ThreadDetailDto,
  _messages: readonly ChatMessageDto[],
  viewer: ComposerViewer,
): { canSend: boolean; reason: ComposerReason | null } {
  let reason: ComposerReason | null = null
  if (!viewer.canSend) {
    reason = 'readOnly'
  } else if (thread.sendRefusal !== null) {
    reason = thread.sendRefusal
  }
  return { canSend: reason === null, reason }
}

export type ToolChipState = 'running' | 'ok' | 'error' | 'denied' | 'unfinished'

/** One tool chip: explicitly denied, running while streaming, unfinished when never resolved, else ok/error. */
export function toolChipState(entry: ToolSummaryEntry, messageStatus: string): ToolChipState {
  if (entry.decision === 'deny') return 'denied'
  if (entry.isError === null) return messageStatus === STREAMING ? 'running' : 'unfinished'
  return entry.isError ? 'error' : 'ok'
}

/** A fresh id matching the API's clientMessageId format `/^[A-Za-z0-9_-]{1,64}$/`. */
export function newClientMessageId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

/** An ACP thread with reported usage but no reported cost is unmetered, not free. */
export function isUnmeteredThread(thread: Pick<ThreadDto, 'backend' | 'costUsd' | 'tokens'>): boolean {
  return thread.backend.kind === 'acp'
    && Number(thread.costUsd) === 0
    && thread.tokens !== null
    && thread.tokens.input + thread.tokens.output > 0
}

/**
 * Format a positive plain-decimal estimate for an unmetered thread. Decimal rounding is performed in integer cents
 * with half-up semantics; no floating-point conversion or thousands grouping is used.
 */
export function estimatedCostText(
  thread: Pick<ThreadDto, 'backend' | 'costUsd' | 'tokens' | 'estimatedCostUsd'>,
): string | null {
  if (!isUnmeteredThread(thread) || typeof thread.estimatedCostUsd !== 'string') return null
  const match = /^(\d+)(?:\.(\d+))?$/.exec(thread.estimatedCostUsd)
  if (!match) return null

  const fraction = match[2] ?? ''
  const cents = BigInt(match[1]) * 100n + BigInt((fraction.slice(0, 2) + '00').slice(0, 2))
  const hasPositiveValue = BigInt(match[1]) > 0n || /[1-9]/.test(fraction)
  if (!hasPositiveValue) return null
  const rounded = cents + ((fraction[2] ?? '0') >= '5' ? 1n : 0n)
  if (rounded === 0n) return '<$0.01'
  const dollars = rounded / 100n
  const remainder = String(rounded % 100n).padStart(2, '0')
  return `~$${dollars}.${remainder}`
}

/** Thread money exactly as received through usd(): `'1.25'`/`'5'` stay `'$1.25'`/`'$5'` (A7). */
export function costText(thread: Pick<ThreadDto, 'costUsd' | 'maxCostUsd'>): string {
  return `${usd(thread.costUsd)} / ${usd(thread.maxCostUsd)}`
}