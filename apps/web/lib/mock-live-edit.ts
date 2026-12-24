/**
 * The rules of live edit: when a comment the viewer saved is sent to the agent, and when it waits. Pure, so every
 * order of saves, answers and re-reads can be tested.
 *
 * Which comments a send carries is the API's to decide: nothing here guesses at it. Holding during an open turn only
 * keeps live edit from flooding the thread's input queue: the API queues or refuses a send of its own accord, so a
 * stale view here costs a queued message, never a lost comment.
 */
export interface LiveState {
  on: boolean
  /** Something was saved that no send of this switch is known to carry. */
  held: boolean
  /** 'undelivered' is a refusal that left a message behind: only another save tries again. */
  attempt: 'idle' | 'sending' | 'waitingApproval' | 'refused' | 'undelivered'
  /** The server's message for the last refusal. Untrusted text. */
  refusal: string | null
  /** The thread has a turn open, as far as known. A send counts as one until a re-read says otherwise. */
  turnOpen: boolean
  /**
   * A send made before the switch was last turned off is still unanswered. Nothing is sent meanwhile: it may yet be
   * held for approval, and a second request could then carry the same comment.
   */
  staleSend: boolean
  /**
   * The comments a held send covers that are still unsent; null until a list read has named them. Only meaningful
   * while waiting for approval.
   */
  awaiting: readonly string[] | null
  /** The saved comments the held send went out for: what is waited for when a list read shows nothing pending. */
  recorded: readonly string[]
}

export type LiveEvent =
  /** `sendInFlight`: a send made before the switch was last turned off is still unanswered. */
  | { type: 'turnedOn'; sendInFlight: boolean }
  | { type: 'turnedOff' }
  /** The viewer saved something of their own. */
  | { type: 'saved' }
  /** The mock was read again. `unsent` is the ids of the open unsent comments. */
  | { type: 'threadChanged'; turnOpen: boolean; unsent: readonly string[] }
  /**
   * The comments were read again. It can end an approval wait, but says nothing about the turn, so sends nothing.
   * `pending`: the unsent comments a held request covers, for a wait that does not know them yet.
   */
  | { type: 'listRead'; unsent: readonly string[]; pending: readonly string[] }
  /** A list read shows that nothing the viewer saved is still unsent. */
  | { type: 'nothingOfMineUnsent' }
  /** The send made before the switch was turned off ended in neither 'sent' nor 'held'. */
  | { type: 'staleSendFailed' }
  /** The send made before the switch was turned off was delivered. */
  | { type: 'staleSendSent' }
  /** The send made before the switch was turned off was held for approval. */
  | { type: 'staleSendHeld'; recorded: readonly string[] }
  | { type: 'sendDone'; kind: 'sent' | 'nothing' }
  | { type: 'sendDone'; kind: 'refused' | 'undelivered'; reason?: string }
  /**
   * `pending`: the comments the held request covers; null when the list could not be read. `recorded`: the saved
   * comments the send went out for.
   */
  | { type: 'sendDone'; kind: 'held'; pending: readonly string[] | null; recorded: readonly string[] }

export interface LiveStepResult {
  state: LiveState
  /** 'reread' asks for the mock again, whose turn decides when what is held goes. */
  effect: 'send' | 'reread' | null
}

export type LiveStatus = 'idle' | 'working' | 'holding' | 'heldIdle' | 'waitingApproval' | 'refused' | 'undelivered'

export const LIVE_OFF: LiveState =
  { on: false, held: false, attempt: 'idle', refusal: null, turnOpen: false, staleSend: false, awaiting: [], recorded: [] }

const stay = (state: LiveState): LiveStepResult => ({ state, effect: null })

const send = (state: LiveState): LiveStepResult =>
  ({ state: { ...state, attempt: 'sending', held: false, refusal: null }, effect: 'send' })

/** A covered comment seen delivered, resolved or deleted is not waited for again, even if it returns to unsent. */
function answered(state: LiveState, unsent: readonly string[]): LiveState {
  if (state.attempt !== 'waitingApproval' || state.awaiting === null) return state
  const awaiting = state.awaiting.filter(id => unsent.includes(id))
  return { ...state, awaiting, attempt: awaiting.length === 0 ? 'idle' : 'waitingApproval' }
}

/**
 * What a held request is taken to cover, from a read that shows `pending`. Nothing pending may mean the request was
 * rejected or expired, so the recorded comments are waited for: it is gone only once they are no longer unsent.
 */
const covered = (pending: readonly string[], recorded: readonly string[]): readonly string[] =>
  pending.length > 0 ? pending : recorded

function sendDone(state: LiveState, event: Extract<LiveEvent, { type: 'sendDone' }>): LiveState {
  switch (event.kind) {
    case 'sent': return { ...state, attempt: 'idle', turnOpen: true }
    case 'held': return {
      ...state,
      attempt: 'waitingApproval',
      awaiting: event.pending === null ? null : covered(event.pending, event.recorded),
      recorded: event.recorded,
    }
    // A save made while this send was in flight is still to be sent.
    case 'nothing': return { ...state, attempt: 'idle' }
    default: return { ...state, attempt: event.kind, held: true, refusal: event.reason ?? null }
  }
}

function saved(state: LiveState): LiveStepResult {
  const free = !state.staleSend && (state.attempt === 'idle' || state.attempt === 'undelivered')
  if (!free) return stay({ ...state, held: true })
  if (!state.turnOpen) return send(state)
  return stay({ ...state, attempt: 'idle', refusal: null, held: true })
}

function listRead(state: LiveState, event: Extract<LiveEvent, { type: 'listRead' }>): LiveStepResult {
  const uncaptured = state.attempt === 'waitingApproval' && state.awaiting === null
  const read = uncaptured ? { ...state, awaiting: covered(event.pending, state.recorded) } : state
  const next = answered(read, event.unsent)
  const ended = next.attempt !== state.attempt
  return { state: next, effect: ended && next.held ? 'reread' : null }
}

/** A send in flight and an approval wait have their own endings. */
function mineSent(state: LiveState): LiveState {
  if (state.attempt === 'sending' || state.attempt === 'waitingApproval') return state
  return { ...state, attempt: 'idle', held: false, refusal: null }
}

/** A request is now outstanding, so nothing more is sent until it ends. */
function staleHeld(state: LiveState, recorded: readonly string[]): LiveState {
  return { ...state, staleSend: false, attempt: 'waitingApproval', awaiting: null, recorded, refusal: null }
}

/**
 * The send from before off and on is over. A delivered one opens a turn until a read says otherwise. What was held
 * back for it is decided on a fresh read.
 */
function staleAnswered(state: LiveState, delivered: boolean): LiveStepResult {
  if (!state.staleSend) return stay(state)
  const next = { ...state, staleSend: false, turnOpen: state.turnOpen || delivered }
  return { state: next, effect: next.held ? 'reread' : null }
}

export function liveStep(state: LiveState, event: LiveEvent): LiveStepResult {
  // The turn is a fact about the thread, so it is followed while off as well.
  if (event.type === 'turnedOff') return stay({ ...LIVE_OFF, turnOpen: state.turnOpen })
  if (event.type === 'turnedOn') {
    if (state.on) return stay(state)
    return stay({ ...LIVE_OFF, on: true, turnOpen: state.turnOpen, staleSend: event.sendInFlight })
  }
  if (event.type === 'threadChanged') {
    const read = { ...state, turnOpen: event.turnOpen }
    if (!read.on) return stay(read)
    const next = answered(read, event.unsent)
    const free = next.attempt === 'idle' || next.attempt === 'refused'
    return next.held && !next.turnOpen && !next.staleSend && free ? send(next) : stay(next)
  }
  if (!state.on) return stay(state)
  if (event.type === 'listRead') return listRead(state, event)
  if (event.type === 'nothingOfMineUnsent') return stay(mineSent(state))
  if (event.type === 'staleSendFailed') return staleAnswered(state, false)
  if (event.type === 'staleSendSent') return staleAnswered(state, true)
  if (event.type === 'staleSendHeld') return stay(staleHeld(state, event.recorded))
  if (event.type === 'saved') return saved(state)
  // The answer of a send this switch no longer waits for changes nothing.
  return stay(state.attempt === 'sending' ? sendDone(state, event) : state)
}

export function liveStatus(state: LiveState): LiveStatus {
  if (state.attempt === 'sending') return 'working'
  if (state.attempt !== 'idle') return state.attempt
  if (!state.held) return 'idle'
  if (state.turnOpen) return 'holding'
  // Held back for an earlier send, which is still on its way.
  return state.staleSend ? 'working' : 'heldIdle'
}
