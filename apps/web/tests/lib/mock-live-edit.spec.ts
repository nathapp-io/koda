import { describe, expect, test } from '@jest/globals'
import { LIVE_OFF, liveStatus, liveStep, type LiveEvent, type LiveState } from '~/lib/mock-live-edit'

/** Runs the events in order; answers the last state and how many sends were asked for. */
function run(events: LiveEvent[], from: LiveState = LIVE_OFF): { state: LiveState; sends: number } {
  return events.reduce((acc, event) => {
    const { state, effect } = liveStep(acc.state, event)
    return { state, sends: acc.sends + (effect === 'send' ? 1 : 0) }
  }, { state: from, sends: 0 })
}

const on: LiveEvent = { type: 'turnedOn', sendInFlight: false }
const saved: LiveEvent = { type: 'saved' }
const turn = (turnOpen: boolean, unsent: string[] = []): LiveEvent => ({ type: 'threadChanged', turnOpen, unsent })
const listed = (unsent: string[], pending: string[] = []): LiveEvent => ({ type: 'listRead', unsent, pending })
/** A held send whose own reload of the list failed; `recorded` are the saved comments it was sent for. */
const unlisted = (...recorded: string[]): LiveEvent => ({ type: 'sendDone', kind: 'held', pending: null, recorded })
const staleHeld = (...recorded: string[]): LiveEvent => ({ type: 'staleSendHeld', recorded })
const mineGone: LiveEvent = { type: 'nothingOfMineUnsent' }
const staleFailed: LiveEvent = { type: 'staleSendFailed' }
const staleSent: LiveEvent = { type: 'staleSendSent' }
const offOnInFlight: LiveEvent[] = [{ type: 'turnedOff' }, { type: 'turnedOn', sendInFlight: true }]
const done = (kind: 'sent' | 'nothing' | 'refused' | 'undelivered', reason?: string): LiveEvent =>
  ({ type: 'sendDone', kind, reason })
const heldFor = (...pending: string[]): LiveEvent => ({ type: 'sendDone', kind: 'held', pending, recorded: [] })

describe('liveStep', () => {
  test('is off and silent by default', () => {
    expect(run([saved, turn(false)]).sends).toBe(0)
    expect(LIVE_OFF).toMatchObject({ on: false, held: false, attempt: 'idle', refusal: null })
  })

  test('turning on sends nothing by itself', () => {
    expect(run([on, turn(false), turn(false)]).sends).toBe(0)
  })

  test('a save with no open turn sends at once', () => {
    const result = run([on, saved])
    expect(result.sends).toBe(1)
    expect(result.state).toMatchObject({ attempt: 'sending', held: false })
    expect(liveStatus(result.state)).toBe('working')
  })

  test('a save during an open turn is held', () => {
    const result = run([on, turn(true), saved])
    expect(result.sends).toBe(0)
    expect(result.state.held).toBe(true)
    expect(liveStatus(result.state)).toBe('holding')
  })

  test('a save while sending is held', () => {
    const result = run([on, saved, saved])
    expect(result.sends).toBe(1)
    expect(result.state.held).toBe(true)
  })

  test('a storm yields exactly one send per turn end', () => {
    const first = run([on, turn(true), saved, saved, turn(true), saved, turn(true)])
    expect(first.sends).toBe(0)
    const ended = run([turn(false), turn(false), saved, saved, turn(false)], first.state)
    expect(ended.sends).toBe(1)
    const second = run([done('sent'), turn(true), saved, turn(true)], ended.state)
    expect(second.sends).toBe(0)
    const again = run([turn(false), turn(false), done('sent'), turn(false), turn(false)], second.state)
    expect(again.sends).toBe(1)
    expect(again.state).toMatchObject({ held: false, attempt: 'idle' })
  })

  test('a save between a send and the first re-read is held, then sent once', () => {
    const between = run([on, saved, done('sent'), saved])
    expect(between.sends).toBe(1)
    expect(between.state).toMatchObject({ held: true, attempt: 'idle', turnOpen: true })
    const reread = run([turn(true)], between.state)
    expect(reread.sends).toBe(0)
    expect(run([turn(false)], reread.state).sends).toBe(1)
  })

  test('a send that waits for approval sends nothing while a covered comment is unsent', () => {
    const waiting = run([
      on, saved, heldFor('a', 'b'), saved, turn(false, ['a', 'b', 'c']), saved, turn(true, ['a']), turn(false, ['a']),
    ])
    expect(waiting.sends).toBe(1)
    expect(waiting.state).toMatchObject({ attempt: 'waitingApproval', held: true, awaiting: ['a'] })
    expect(liveStatus(waiting.state)).toBe('waitingApproval')
  })

  test('once every covered comment has gone, what was saved meanwhile is sent once', () => {
    const waiting = run([on, saved, heldFor('a'), saved])
    expect(run([turn(false, ['z']), turn(false, ['z'])], waiting.state).sends).toBe(1)
  })

  test('a covered comment that was once seen gone is not waited for again', () => {
    const waiting = run([on, saved, heldFor('a', 'b'), turn(false, ['b'])])
    expect(run([turn(false, ['a'])], waiting.state).state.attempt).toBe('idle')
  })

  test('the comment list ending the wait asks for a fresh read of the mock, and does not send', () => {
    const waiting = run([on, saved, heldFor('a'), saved]).state
    const step = liveStep(waiting, listed([]))
    expect(step.effect).toBe('reread')
    expect(step.state).toMatchObject({ attempt: 'idle', held: true })
    expect(run([turn(false)], step.state).sends).toBe(1)
  })

  test('the comment list ending the wait with nothing held asks for nothing', () => {
    const waiting = run([on, saved, heldFor('a')]).state
    expect(liveStep(waiting, listed([])).effect).toBeNull()
  })

  test('the comment list changes nothing outside an approval wait', () => {
    const held = run([on, turn(true), saved])
    expect(run([listed([])], held.state).state).toBe(held.state)
  })

  test('off and on again leaves an approval wait', () => {
    const result = run([on, saved, heldFor('a'), { type: 'turnedOff' }, on, saved])
    expect(result.sends).toBe(2)
  })

  test('on again while the earlier send is unanswered, saves are held whatever the re-reads say', () => {
    const again = run([on, saved, ...offOnInFlight, saved])
    expect(again.sends).toBe(1)
    const reread = run([turn(false), saved, turn(true), turn(false), turn(false)], again.state)
    expect(reread.sends).toBe(0)
    expect(reread.state).toMatchObject({ held: true, staleSend: true, turnOpen: false })
    expect(liveStatus(reread.state)).toBe('working')
  })

  test('an earlier send that delivered counts as a turn until the next re-read, then what was held goes once', () => {
    const blocked = run([on, saved, ...offOnInFlight, saved, turn(false)]).state
    const step = liveStep(blocked, staleSent)
    expect(step.effect).toBe('reread')
    expect(step.state).toMatchObject({ held: true, staleSend: false, turnOpen: true })
    expect(run([turn(false), turn(false)], step.state).sends).toBe(1)
  })

  test('an earlier send that delivered with nothing held asks for nothing', () => {
    const again = run([on, saved, ...offOnInFlight]).state
    expect(liveStep(again, staleSent)).toMatchObject({ effect: null, state: { staleSend: false, turnOpen: true } })
  })

  test('a send that left a message behind waits for the next save, not the next thread change', () => {
    const dead = run([on, saved, saved, done('undelivered', 'did not reach the agent')])
    expect(dead.state).toMatchObject({ attempt: 'undelivered', held: true, refusal: 'did not reach the agent' })
    expect(liveStatus(dead.state)).toBe('undelivered')
    const burst = run([turn(false), turn(true), turn(false), turn(false), listed([])], dead.state)
    expect(burst.sends).toBe(0)
    expect(run([saved], burst.state).sends).toBe(1)
  })

  test('a save during a turn after such a send is sent when the turn ends', () => {
    const dead = run([on, saved, done('undelivered', 'x'), turn(true), saved])
    expect(dead.sends).toBe(1)
    expect(dead.state).toMatchObject({ attempt: 'idle', held: true, refusal: null })
    expect(run([turn(false)], dead.state).sends).toBe(1)
  })

  test.each([
    'The thread is busy with another message',
    'The input queue of this thread is full',
    'The thread reached its cost cap',
    'The thread is archived',
  ])('a refusal (%s) keeps the comments held until the next thread change', (reason) => {
    const refused = run([on, saved, done('refused', reason), saved, saved])
    expect(refused.sends).toBe(1)
    expect(refused.state).toMatchObject({ attempt: 'refused', held: true, refusal: reason })
    expect(liveStatus(refused.state)).toBe('refused')
    const openTurn = run([turn(true)], refused.state)
    expect(openTurn.sends).toBe(0)
    const next = run([turn(false)], openTurn.state)
    expect(next.sends).toBe(1)
    expect(next.state).toMatchObject({ attempt: 'sending', refusal: null, held: false })
  })

  test('nothing to send keeps a save made while that send was in flight', () => {
    const result = run([on, saved, saved, done('nothing')])
    expect(result.state).toMatchObject({ attempt: 'idle', held: true })
    expect(run([turn(false), done('nothing'), turn(false), turn(false)], result.state).sends).toBe(1)
  })

  test('nothing to send with no later save leaves nothing held', () => {
    const result = run([on, saved, done('nothing'), turn(false)])
    expect(result.sends).toBe(1)
    expect(result.state).toMatchObject({ attempt: 'idle', held: false })
  })

  test('a held send whose covered comments could not be read keeps waiting until a list read shows them', () => {
    const waiting = run([on, saved, unlisted(), saved, turn(false), turn(false, ['a']), saved, turn(false)])
    expect(waiting.sends).toBe(1)
    expect(waiting.state).toMatchObject({ attempt: 'waitingApproval', held: true, awaiting: null })
    const captured = run([listed(['a', 'b'], ['a'])], waiting.state)
    expect(captured.state).toMatchObject({ attempt: 'waitingApproval', awaiting: ['a'] })
    expect(run([turn(false, ['b'])], captured.state).sends).toBe(1)
  })

  test('a list read that shows nothing covered ends a wait that had not captured yet', () => {
    const waiting = run([on, saved, unlisted(), saved]).state
    const step = liveStep(waiting, listed(['a'], []))
    expect(step.effect).toBe('reread')
    expect(step.state).toMatchObject({ attempt: 'idle', held: true, awaiting: [] })
  })

  test.each([
    ['a list that could not be read', unlisted('a')],
    ['a list showing nothing pending', { type: 'sendDone', kind: 'held', pending: [], recorded: ['a'] } as LiveEvent],
  ])('after %s, waits on the recorded comments while they are unsent and nothing is pending', (_name, held) => {
    const waiting = run([on, saved, held, saved]).state
    const kept = run([listed(['a', 'b'], []), turn(false, ['a', 'b']), saved], waiting)
    expect(kept.sends).toBe(0)
    expect(kept.state).toMatchObject({ attempt: 'waitingApproval', awaiting: ['a'] })
    const gone = liveStep(kept.state, listed(['b'], []))
    expect(gone.effect).toBe('reread')
    expect(gone.state.attempt).toBe('idle')
  })

  test('ends the wait at the first read when nothing is pending and the recorded comments are gone', () => {
    const waiting = run([on, saved, unlisted('a'), saved]).state
    const step = liveStep(waiting, listed(['b'], []))
    expect(step.effect).toBe('reread')
    expect(step.state).toMatchObject({ attempt: 'idle', held: true })
  })

  test('a send from before off and on that is held starts an approval wait, and sends nothing', () => {
    const again = run([on, saved, ...offOnInFlight, saved]).state
    const waiting = run([staleHeld('a'), saved, turn(false, ['a', 'b']), saved], again)
    expect(waiting.sends).toBe(0)
    expect(waiting.state).toMatchObject({ attempt: 'waitingApproval', held: true, awaiting: null, staleSend: false })
    const delivered = run([listed(['b'], [])], waiting.state)
    expect(run([turn(false, ['b']), turn(false, ['b'])], delivered.state).sends).toBe(1)
  })

  test('an earlier send held changes nothing while off', () => {
    expect(run([staleHeld('a')]).state).toBe(LIVE_OFF)
  })

  test.each([
    ['an undelivered send', [on, saved, done('undelivered', 'x')]],
    ['a refused send', [on, saved, done('refused', 'x')]],
    ['a hold', [on, turn(true), saved]],
  ])('once nothing of the viewer is unsent, %s is over', (_name, events) => {
    const after = run([...events, mineGone])
    expect(after.state).toMatchObject({ attempt: 'idle', held: false, refusal: null })
    expect(run([turn(false), turn(false)], after.state).sends).toBe(0)
  })

  test.each([
    ['while sending', [on, saved, saved]],
    ['while waiting for approval', [on, saved, heldFor('a'), saved]],
  ])('nothing unsent changes nothing %s', (_name, events) => {
    const before = run(events).state
    expect(run([mineGone], before).state).toBe(before)
  })

  test('a comment held with no open turn says so', () => {
    const result = run([on, saved, saved, done('nothing')])
    expect(liveStatus(result.state)).toBe('heldIdle')
  })

  test('a failed earlier send ends the hold on a fresh read, then what was held goes once', () => {
    const again = run([on, saved, ...offOnInFlight, saved]).state
    const step = liveStep(again, staleFailed)
    expect(step.effect).toBe('reread')
    expect(step.state).toMatchObject({ held: true, staleSend: false, turnOpen: false })
    expect(liveStatus(step.state)).toBe('heldIdle')
    expect(run([turn(false), turn(false)], step.state).sends).toBe(1)
  })

  test('a turn the thread really has outlasts a failed earlier send', () => {
    const seen = run([on, saved, ...offOnInFlight, saved, turn(true)]).state
    expect(liveStatus(seen)).toBe('holding')
    expect(liveStep(seen, staleFailed).state.turnOpen).toBe(true)
  })

  test('turning off again, with the earlier send answered, sends on the next save', () => {
    const result = run([on, saved, ...offOnInFlight, staleFailed, { type: 'turnedOff' }, on, saved])
    expect(result.sends).toBe(2)
  })

  test('turning off mid-hold clears it and never sends', () => {
    const result = run([on, turn(true), saved, { type: 'turnedOff' }, turn(false), saved, done('sent')])
    expect(result.sends).toBe(0)
    expect(result.state).toMatchObject({ on: false, held: false, attempt: 'idle', refusal: null })
  })

  test('remembers an open turn seen while off', () => {
    expect(run([turn(true), on, saved]).sends).toBe(0)
  })
})

/** mulberry32: the same seed gives the same sequence, so a failure can be replayed. */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** What the model knows about the sends: the one this switch waits for, and those from before it was turned off. */
interface Flights { current: boolean; stale: number }

function anyEvent(next: () => number, flights: Flights): LiveEvent {
  const pick = <T>(items: T[]): T => items[Math.floor(next() * items.length)] as T
  const ids = (): string[] => ['a', 'b'].filter(() => next() < 0.5)
  const answers: (() => LiveEvent)[] = [
    () => done(pick(['sent', 'sent', 'nothing', 'refused', 'undelivered']), 'r'), () => done('sent'),
    () => ({ type: 'sendDone', kind: 'held', pending: ids(), recorded: ids() }), () => unlisted(...ids()),
  ]
  return pick<() => LiveEvent>([
    () => ({ type: 'turnedOn', sendInFlight: flights.stale > 0 }),
    () => ({ type: 'turnedOff' }),
    () => saved, () => saved, () => saved,
    () => turn(next() < 0.4, ids()), () => turn(false, ids()), () => turn(false, ids()),
    () => listed(ids(), ids()),
    () => mineGone,
    ...(flights.stale > 0 ? [() => staleFailed, () => staleSent, () => staleHeld(...ids())] : []),
    ...(flights.current ? [...answers, ...answers] : []),
    // Turning off with a send in flight, and on again, is what makes an earlier send.
    ...(flights.current ? [() => ({ type: 'turnedOff' }) as LiveEvent, () => ({ type: 'turnedOff' }) as LiveEvent] : []),
    ...(flights.stale > 0 ? [() => ({ type: 'turnedOn', sendInFlight: true }) as LiveEvent, () => staleHeld(...ids())] : []),
  ])()
}

/** An approval wait the model knows began; `ids` is null until a list read names what it covers. */
type Wait = { ids: string[] | null; recorded: readonly string[] } | null

/** What a read that shows `pending` says the held send covers. */
const coveredBy = (pending: readonly string[], recorded: readonly string[]): string[] =>
  [...(pending.length > 0 ? pending : recorded)]

/** The wait after `event`: only the covered comments all being gone, or off, ends one. */
function waitAfter(wait: Wait, event: LiveEvent): Wait {
  if (event.type === 'turnedOff' || wait === null) return null
  if (event.type !== 'threadChanged' && event.type !== 'listRead') return wait
  const covered = wait.ids ?? (event.type === 'listRead' ? coveredBy(event.pending, wait.recorded) : null)
  if (covered === null) return wait
  const left = covered.filter(id => event.unsent.includes(id))
  return left.length === 0 ? null : { ...wait, ids: left }
}

describe('liveStep over random sequences', () => {
  test('never sends when it must not, and never strands a held save', () => {
    let sends = 0
    let waits = 0
    let staleWaits = 0
    for (let seed = 1; seed <= 1000; seed += 1) {
      const next = random(seed)
      let state = LIVE_OFF
      /** A save no successful send is known to have carried, and one made since the last send was asked for. */
      let unsentSave = false
      let savedSinceSend = false
      let flights: Flights = { current: false, stale: 0 }
      let wait: Wait = null
      for (let i = 0; i < 80; i += 1) {
        const event = anyEvent(next, flights)
        const before = state
        const { state: after, effect } = liveStep(before, event)
        const at = `seed ${seed}, step ${i}, ${event.type}`
        if (event.type === 'turnedOff') {
          unsentSave = false
          flights = { current: false, stale: flights.stale + (flights.current ? 1 : 0) }
        }
        if (event.type === 'staleSendFailed' || event.type === 'staleSendSent') {
          flights = { ...flights, stale: flights.stale - 1 }
        }
        if (event.type === 'staleSendHeld') {
          flights = { ...flights, stale: flights.stale - 1 }
          if (before.on) {
            wait = { ids: null, recorded: event.recorded }
            staleWaits += 1
          }
        }
        if (event.type === 'saved' && before.on) { unsentSave = true; savedSinceSend = true }
        if (event.type === 'nothingOfMineUnsent' && before.attempt !== 'sending' && before.attempt !== 'waitingApproval') {
          unsentSave = false
        }
        wait = waitAfter(wait, event)
        if (event.type === 'sendDone') {
          flights = { ...flights, current: false }
          if (event.kind === 'sent') unsentSave = savedSinceSend
          if (event.kind === 'held') {
            const ids = event.pending === null ? null : coveredBy(event.pending, event.recorded)
            wait = { ids, recorded: event.recorded }
            waits += 1
          }
        }
        if (effect === 'send') {
          sends += 1
          expect([at, 'unanswered earlier send', flights.stale]).toEqual([at, 'unanswered earlier send', 0])
          expect([at, flights.current]).toEqual([at, false])
          expect([at, wait]).toEqual([at, null])
          expect([at, before.on && after.on]).toEqual([at, true])
          expect([at, unsentSave]).toEqual([at, true])
          flights = { ...flights, current: true }
          savedSinceSend = false
        }
        state = after
        if (state.on && state.attempt === 'idle' && state.held) {
          // Held for an earlier send, its answer asks for the read that sends; otherwise the read itself does.
          const [answer, wanted]: [LiveEvent, string] = flights.stale > 0 ? [staleFailed, 'reread'] : [turn(false), 'send']
          expect([at, liveStep(state, answer).effect]).toEqual([at, wanted])
        }
      }
    }
    expect(sends).toBeGreaterThan(1000)
    expect(waits).toBeGreaterThan(100)
    expect(staleWaits).toBeGreaterThan(100)
  })
})
