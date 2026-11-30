import { describe, expect, test } from '@jest/globals'
import { boardFilterOptions, filterBoardTickets, type BoardTicket } from '../../lib/board-filters'

/** R3-14: the board filters by assignee, type and label as well as priority and search. */
const ticket = (over: Partial<BoardTicket>): BoardTicket => ({
  id: 't', ref: 'SB-1', title: 'Title', type: 'BUG', priority: 'LOW', assignee: null, labels: [], ...over,
})
const tickets = [
  ticket({ id: 'a', ref: 'SB-1', assignee: { kind: 'user', id: 'u1', name: 'Zoe' }, labels: [{ id: 'l1', name: 'ui' }] }),
  ticket({ id: 'b', ref: 'SB-2', type: 'ENHANCEMENT', priority: 'HIGH', assignee: { kind: 'agent', id: 'a1', name: 'Bot' } }),
  ticket({ id: 'c', ref: 'SB-3', labels: [{ id: 'l2', name: 'api' }, { id: 'l1', name: 'ui' }] }),
]
const ids = (list: BoardTicket[]) => list.map((t) => t.id)

describe('filterBoardTickets', () => {
  test('no filter keeps every ticket', () => {
    expect(ids(filterBoardTickets(tickets, {}))).toEqual(['a', 'b', 'c'])
  })
  test('an assignee id keeps that assignee\'s tickets', () => {
    expect(ids(filterBoardTickets(tickets, { assigneeId: 'a1' }))).toEqual(['b'])
  })
  test('the unassigned choice keeps tickets with no assignee', () => {
    expect(ids(filterBoardTickets(tickets, { assigneeId: 'none' }))).toEqual(['c'])
  })
  test('a type keeps tickets of that type', () => {
    expect(ids(filterBoardTickets(tickets, { type: 'ENHANCEMENT' }))).toEqual(['b'])
  })
  test('a label id keeps tickets carrying that label', () => {
    expect(ids(filterBoardTickets(tickets, { labelId: 'l1' }))).toEqual(['a', 'c'])
  })
  test('filters combine with search and priority', () => {
    expect(ids(filterBoardTickets(tickets, { labelId: 'l1', search: 'sb-3' }))).toEqual(['c'])
    expect(ids(filterBoardTickets(tickets, { priority: 'HIGH', type: 'BUG' }))).toEqual([])
  })
})

describe('boardFilterOptions', () => {
  test('lists the assignees, types and labels present on the board, each once and sorted by name', () => {
    expect(boardFilterOptions(tickets)).toEqual({
      assignees: [{ id: 'a1', name: 'Bot' }, { id: 'u1', name: 'Zoe' }],
      types: ['BUG', 'ENHANCEMENT'],
      labels: [{ id: 'l2', name: 'api' }, { id: 'l1', name: 'ui' }],
    })
  })
})

describe('activeBoardFilters (R3-14 review)', () => {
  test('a selected assignee or label no longer on the board resets; unassigned and present values stay', async () => {
    const { activeBoardFilters } = await import('../../lib/board-filters')
    const options = boardFilterOptions(tickets)
    expect(activeBoardFilters({ assigneeId: 'gone', labelId: 'gone-label', type: 'TASK' }, options)).toEqual({ assigneeId: '', labelId: '', type: '' })
    expect(activeBoardFilters({ assigneeId: 'none', labelId: 'l1', type: 'BUG' }, options)).toEqual({ assigneeId: 'none', labelId: 'l1', type: 'BUG' })
  })
})
