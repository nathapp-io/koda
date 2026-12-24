import { describe, expect, test } from '@jest/globals'
import { LIVE_OFF, liveStatus, liveStep, type LiveEvent, type LiveState } from '~/lib/mock-live-edit'

/** Runs the events in order; answers the last state and how many sends were asked for. */
function run(events: LiveEvent[], from: LiveState = LIVE_OFF): { state: LiveState; sends: number } {
  return events.reduce((acc, event) => {
    const { state, effect } = liveStep(acc.state, event)
    return { state, sends: acc.sends + (effect === 'send' ? 1 : 0) }
  }, { state: from, sends: 0 })
}

const on: LiveEvent = { type: 'turnedOn' }
const saved: LiveEvent = { type: 'saved' }
const turn = (turnOpen: boolean, ownPending = 0): LiveEvent => ({ type: 'threadChanged', turnOpen, ownPending })
const done = (kind: 'sent' | 'held' | 'nothing' | 'refused', reason?: string): LiveEvent =>
  ({ type: 'sendDone', kind, reason })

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

  test('a send that waits for approval sends nothing more while the comments are pending', () => {
    const waiting = run([on, saved, done('held'), saved, saved, turn(false, 1), turn(true, 1), turn(false, 1)])
    expect(waiting.sends).toBe(1)
    expect(waiting.state).toMatchObject({ attempt: 'waitingApproval', held: true })
    expect(liveStatus(waiting.state)).toBe('waitingApproval')
  })

  test('once nothing of the viewer is pending, what was saved meanwhile is sent once', () => {
    const waiting = run([on, saved, done('held'), saved])
    const delivered = run([turn(false, 0), turn(false, 0)], waiting.state)
    expect(delivered.sends).toBe(1)
  })

  test('the comment list can end the wait, but only a thread change sends', () => {
    const waiting = run([on, saved, done('held'), saved, turn(false, 1)])
    const listed = run([{ type: 'listRead', ownPending: 0 }], waiting.state)
    expect(listed.sends).toBe(0)
    expect(listed.state).toMatchObject({ attempt: 'idle', held: true })
    expect(run([turn(false)], listed.state).sends).toBe(1)
  })

  test('the comment list changes nothing outside an approval wait', () => {
    const held = run([on, turn(true), saved])
    expect(run([{ type: 'listRead', ownPending: 0 }], held.state).state).toBe(held.state)
  })

  test('off and on again leaves an approval wait', () => {
    const result = run([on, saved, done('held'), { type: 'turnedOff' }, on, saved])
    expect(result.sends).toBe(2)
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

  test('nothing to send ends the attempt with nothing held', () => {
    const result = run([on, saved, saved, done('nothing'), turn(false)])
    expect(result.sends).toBe(1)
    expect(result.state).toMatchObject({ attempt: 'idle', held: false })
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
