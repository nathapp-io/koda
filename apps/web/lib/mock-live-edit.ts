/**
 * The rules of live edit: when a comment the viewer saved is sent to the agent, and when it waits. Pure, so every
 * order of saves, answers and re-reads can be tested.
 *
 * Holding during an open turn only keeps live edit from flooding the thread's input queue: the API queues or refuses
 * a send of its own accord, so a stale view here costs a queued message, never a lost comment.
 */
export interface LiveState {
  on: boolean
  /** Something was saved that no send of this switch is known to carry. */
  held: boolean
  attempt: 'idle' | 'sending' | 'waitingApproval' | 'refused'
  /** The server's message for the last refusal. Untrusted text. */
  refusal: string | null
  /** The thread has a turn open, as far as known. A send counts as one until a re-read says otherwise. */
  turnOpen: boolean
}

export type LiveEvent =
  | { type: 'turnedOn' }
  | { type: 'turnedOff' }
  /** The viewer saved something of their own. */
  | { type: 'saved' }
  /**
   * The mock was read again. `ownPending` counts the viewer's unsent comments that a held send covers: none left
   * means the request was answered (the comments went out, or are to be sent again).
   */
  | { type: 'threadChanged'; turnOpen: boolean; ownPending: number }
  /** The comments were read again. It can end an approval wait, but says nothing about the turn, so sends nothing. */
  | { type: 'listRead'; ownPending: number }
  | { type: 'sendDone'; kind: 'sent' | 'held' | 'nothing' | 'refused'; reason?: string }

export interface LiveStepResult {
  state: LiveState
  effect: 'send' | null
}

export type LiveStatus = 'idle' | 'working' | 'holding' | 'waitingApproval' | 'refused'

export const LIVE_OFF: LiveState = { on: false, held: false, attempt: 'idle', refusal: null, turnOpen: false }

const stay = (state: LiveState): LiveStepResult => ({ state, effect: null })

const send = (state: LiveState): LiveStepResult =>
  ({ state: { ...state, attempt: 'sending', held: false, refusal: null }, effect: 'send' })

const answered = (state: LiveState, ownPending: number): LiveState =>
  state.attempt === 'waitingApproval' && ownPending === 0 ? { ...state, attempt: 'idle' } : state

export function liveStep(state: LiveState, event: LiveEvent): LiveStepResult {
  // The turn is a fact about the thread, so it is followed while off as well.
  if (event.type === 'turnedOff') return stay({ ...LIVE_OFF, turnOpen: state.turnOpen })
  if (event.type === 'turnedOn') return stay(state.on ? state : { ...LIVE_OFF, on: true, turnOpen: state.turnOpen })
  if (event.type === 'threadChanged') {
    const read = { ...state, turnOpen: event.turnOpen }
    if (!read.on) return stay(read)
    const next = answered(read, event.ownPending)
    const free = next.attempt === 'idle' || next.attempt === 'refused'
    return next.held && !next.turnOpen && free ? send(next) : stay(next)
  }
  if (!state.on) return stay(state)
  if (event.type === 'listRead') return stay(answered(state, event.ownPending))
  if (event.type === 'saved') {
    return state.attempt === 'idle' && !state.turnOpen ? send(state) : stay({ ...state, held: true })
  }
  // The answer of a send this switch no longer waits for changes nothing.
  if (state.attempt !== 'sending') return stay(state)
  switch (event.kind) {
    case 'sent': return stay({ ...state, attempt: 'idle', turnOpen: true })
    case 'held': return stay({ ...state, attempt: 'waitingApproval' })
    case 'nothing': return stay({ ...state, attempt: 'idle', held: false })
    case 'refused': return stay({ ...state, attempt: 'refused', held: true, refusal: event.reason ?? null })
  }
}

export function liveStatus(state: LiveState): LiveStatus {
  if (state.attempt === 'sending') return 'working'
  if (state.attempt === 'waitingApproval' || state.attempt === 'refused') return state.attempt
  return state.held && state.turnOpen ? 'holding' : 'idle'
}
