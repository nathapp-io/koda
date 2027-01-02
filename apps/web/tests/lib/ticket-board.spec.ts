import { describe, expect, test } from '@jest/globals'
import { isRecentlyDone, laneOf, laneTickets, needsYou, workHref, workLine, type TicketStatus, type TicketWork } from '../../lib/ticket-board'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

const now = new Date('2027-01-02T12:00:00Z')
const work = (over: Partial<TicketWork> = {}): TicketWork => ({ kind: 'running', step: null, count: null, at: now.toISOString(), jobId: null, flowId: null, ...over })

describe('ticket board lanes', () => {
  test('every status has one lane', () => {
    const lanes = (['CREATED', 'VERIFIED', 'IN_PROGRESS', 'VERIFY_FIX', 'CLOSED', 'REJECTED'] as TicketStatus[]).map(laneOf)
    expect(lanes).toEqual(['todo', 'todo', 'progress', 'check', 'done', 'done'])
  })

  test('confirmed reports come before new ones, the rest keeps the order of the list', () => {
    const rows = [{ id: 1, status: 'CREATED' }, { id: 2, status: 'VERIFIED' }, { id: 3, status: 'CREATED' }, { id: 4, status: 'REJECTED' }, { id: 5, status: 'CLOSED' }] as Array<{ id: number; status: TicketStatus }>
    expect(laneTickets(rows, 'todo').map(row => row.id)).toEqual([2, 1, 3])
    expect(laneTickets(rows, 'done').map(row => row.id)).toEqual([4, 5])
  })

  test('a finished ticket is recent for seven days', () => {
    expect(isRecentlyDone({ status: 'CLOSED', updatedAt: '2026-12-26T12:00:01Z' }, now)).toBe(true)
    expect(isRecentlyDone({ status: 'CLOSED', updatedAt: '2026-12-26T12:00:00Z' }, now)).toBe(false)
    expect(isRecentlyDone({ status: 'CLOSED' }, now)).toBe(true)
  })
})

describe('what needs a person', () => {
  test('a fix to check, questions and failed work do; running, waiting and finished tickets do not', () => {
    expect(needsYou({ status: 'VERIFY_FIX' })).toBe(true)
    expect(needsYou({ status: 'IN_PROGRESS', work: work({ kind: 'questions' }) })).toBe(true)
    expect(needsYou({ status: 'IN_PROGRESS', work: work({ kind: 'failed' }) })).toBe(true)
    expect(needsYou({ status: 'IN_PROGRESS', work: work({ kind: 'merge' }) })).toBe(true)
    expect(needsYou({ status: 'IN_PROGRESS', work: work() })).toBe(false)
    expect(needsYou({ status: 'IN_PROGRESS', work: work({ kind: 'waiting' }) })).toBe(false)
    expect(needsYou({ status: 'CLOSED', work: work({ kind: 'failed' }) })).toBe(false)
    expect(needsYou({ status: 'IN_PROGRESS', work: null })).toBe(false)
  })
})

describe('the work line', () => {
  const messages = (locale: unknown, key: string) => key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], locale)

  test('every line has words in both languages', () => {
    const steps = ['SPEC_REVIEW', 'PLAN', 'PRD_REVIEW', 'RUN', 'RULE', 'REVIEW', 'FIX', 'UNKNOWN', null]
    const lines = [...steps.map(step => work({ step })), work({ kind: 'questions', count: 2 }), work({ kind: 'failed' }), work({ kind: 'merge' }), work({ kind: 'waiting' }), work({ kind: 'waiting', step: 'WAITING_MERGE' }), work({ kind: 'waiting', step: 'WAITING_TURN' })].map(workLine)
    for (const line of lines) for (const locale of [en, zh]) expect(typeof messages(locale, line?.key ?? '')).toBe('string')
  })

  test('an unknown step says only that it runs, and no work says nothing', () => {
    expect(workLine(work({ step: 'NEW_STEP' }))?.key).toBe('tickets.work.running')
    expect(workLine(null)).toBeNull()
    expect(workLine(undefined)).toBeNull()
  })

  test('the link goes to the flow first, then to the job', () => {
    expect(workHref('web', work({ flowId: 'f1', jobId: 'j1' }))).toBe('/web/flows/f1')
    expect(workHref('web', work({ jobId: 'j1' }))).toBe('/web/fleet/jobs/j1')
    expect(workHref('web', work())).toBeNull()
    expect(workHref('web', null)).toBeNull()
  })
})
