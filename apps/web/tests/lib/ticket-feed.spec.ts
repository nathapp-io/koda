import { describe, expect, test } from '@jest/globals'
import { mergeTicketFeed, prNextHint, ticketFeedEvents } from '../../lib/ticket-feed'
import type { FeedLink, TicketHistoryEntry } from '../../lib/ticket-feed'

const entry = (over: Partial<TicketHistoryEntry>): TicketHistoryEntry => ({
  id: 'h', kind: 'created', fromStatus: null, toStatus: null, assigneeName: null, unassigned: false, actorName: 'Ann', createdAt: '2026-11-01T00:00:00.000Z', ...over,
})
const pr = (over: Partial<FeedLink>): FeedLink => ({
  id: 'l', url: 'https://github.com/o/r/pull/9', createdAt: '2026-11-02T00:00:00.000Z', prNumber: 9, prState: 'open', prUpdatedAt: null, ...over,
})

describe('ticketFeedEvents (R3-16)', () => {
  test('maps history rows and PR links to events, oldest first', () => {
    const events = ticketFeedEvents(
      [
        entry({ id: 'a', kind: 'assigned', assigneeName: 'Bo', createdAt: '2026-11-03T00:00:00.000Z' }),
        entry({ id: 'c', kind: 'created', createdAt: '2026-11-01T00:00:00.000Z' }),
        entry({ id: 's', kind: 'status', fromStatus: 'CREATED', toStatus: 'VERIFIED', createdAt: '2026-11-04T00:00:00.000Z' }),
      ],
      [pr({ id: 'p', prState: 'merged', createdAt: '2026-11-02T00:00:00.000Z', prUpdatedAt: '2026-11-05T00:00:00.000Z' })],
    )
    expect(events.map((event) => `${event.type}@${event.at.slice(8, 10)}`)).toEqual([
      'created@01', 'prLinked@02', 'assigned@03', 'status@04', 'prMerged@05',
    ])
    expect(events.find((event) => event.type === 'status')).toMatchObject({ fromStatus: 'CREATED', toStatus: 'VERIFIED', actorName: 'Ann' })
    expect(events.find((event) => event.type === 'prMerged')).toMatchObject({ prNumber: 9 })
  })

  test('a closed PR adds a closed event; a link that is not a PR adds nothing', () => {
    const events = ticketFeedEvents([], [
      pr({ id: 'p', prState: 'closed', prUpdatedAt: '2026-11-06T00:00:00.000Z' }),
      { id: 'doc', url: 'https://example.com/spec', createdAt: '2026-11-02T00:00:00.000Z' },
    ])
    expect(events.map((event) => event.type)).toEqual(['prLinked', 'prClosed'])
  })
})

describe('mergeTicketFeed (R3-16)', () => {
  test('interleaves comments and events by time, a comment first on a tie', () => {
    const feed = mergeTicketFeed(
      [{ id: 'c1', createdAt: '2026-11-02T00:00:00.000Z' }, { id: 'c2', createdAt: '2026-11-04T00:00:00.000Z' }],
      ticketFeedEvents([entry({ id: 'e1', createdAt: '2026-11-01T00:00:00.000Z' }), entry({ id: 'e2', kind: 'status', createdAt: '2026-11-02T00:00:00.000Z' })], []),
    )
    expect(feed.map((item) => (item.kind === 'comment' ? item.comment.id : item.event.id))).toEqual(['e1', 'c1', 'e2', 'c2'])
  })
})

describe('prNextHint (R3-15)', () => {
  test('a merged PR in Verify fix says the ticket is ready to close', () => {
    expect(prNextHint('VERIFY_FIX', [pr({ prState: 'merged', prNumber: 1 })])).toEqual({ kind: 'mergedVerify', prNumber: 1 })
  })
  test('a merged PR while in progress says to submit the fix', () => {
    expect(prNextHint('IN_PROGRESS', [pr({ prState: 'merged', prNumber: 3 })])).toEqual({ kind: 'merged', prNumber: 3 })
  })
  test('a merged PR before the work started gives no hint: Submit Fix is not available yet', () => {
    expect(prNextHint('CREATED', [pr({ prState: 'merged' })])).toBeNull()
    expect(prNextHint('VERIFIED', [pr({ prState: 'merged' })])).toBeNull()
  })
  test('only closed PRs say the PR was closed without merging', () => {
    expect(prNextHint('IN_PROGRESS', [pr({ prState: 'closed', prNumber: 9 })])).toEqual({ kind: 'closed', prNumber: 9 })
  })
  test('an open PR next to a closed one, no PR, or a finished ticket gives no hint', () => {
    expect(prNextHint('IN_PROGRESS', [pr({ prState: 'closed' }), pr({ id: 'o', prState: 'open' })])).toBeNull()
    expect(prNextHint('IN_PROGRESS', [])).toBeNull()
    expect(prNextHint('CLOSED', [pr({ prState: 'merged' })])).toBeNull()
    expect(prNextHint('REJECTED', [pr({ prState: 'closed' })])).toBeNull()
  })
})
