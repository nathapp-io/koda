import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  applyDelta,
  canDiscardMessage,
  composerState,
  costText,
  hasQueuedInput,
  isTurnRunning,
  isUnmeteredThread,
  mergeMessages,
  newClientMessageId,
  refetchAfterSeq,
  sessionLabel,
  toolChipState,
} from '~/lib/thread-view'
import type { ChatMessageDto, ThreadDetailDto, ToolSummaryEntry } from '~/lib/thread-types'

const message = (overrides: Record<string, unknown> = {}): ChatMessageDto => ({
  id: 'm1',
  seq: 1,
  jobId: 'j1',
  turnId: 't1',
  role: 'assistant',
  authorUserId: 'u1',
  clientMessageId: null,
  content: '',
  toolSummary: null,
  status: 'complete',
  errorReason: null,
  usage: null,
  costUsd: null,
  costSource: null,
  createdAt: '2026-10-14T00:00:00.000Z',
  ...overrides,
})

/** An optimistic entry: the local echo of a send, keyed by clientMessageId. */
const optimistic = (clientMessageId: string): ChatMessageDto => ({
  id: `local:${clientMessageId}`,
  clientMessageId,
  status: 'pending',
} as ChatMessageDto)

const thread = (overrides: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 't1',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'f1',
  title: 'Plan the auth flow',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/f1/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  ...overrides,
})

const toolEntry = (overrides: Record<string, unknown> = {}): ToolSummaryEntry => ({
  callId: 'c1',
  name: 'search_repo',
  input: '{"query":"auth"}',
  isError: null,
  preview: '',
  decidedBy: null,
  ...overrides,
})

describe('US-002 thread-view', () => {
  test('US-002 AC1: applyDelta appends the delta text to the matching message in a new array', () => {
    const messages: ChatMessageDto[] = [message({ id: 'a', status: 'streaming', content: 'He' })]
    const result = applyDelta(messages, 'a', 'llo')

    expect(result).not.toBeNull()
    expect(result).not.toBe(messages)
    expect(result?.length).toBe(1)
    expect(result?.[0].content).toBe('Hello')
    // The call must not mutate the input list it was handed.
    expect(messages[0].content).toBe('He')
  })

  test('US-002 AC3: mergeMessages drops the optimistic entry once incoming holds a message with its clientMessageId', () => {
    const m5 = message({ id: 'm5', seq: 5, clientMessageId: 'c1', status: 'pending' })
    const result = mergeMessages([optimistic('c1')], [m5])

    expect(result).toEqual([m5])
    expect(result.map(m => m.id)).toEqual(['m5'])
  })

  test('US-002 AC4: mergeMessages orders real messages by seq with optimistic entries last', () => {
    const current: ChatMessageDto[] = [
      message({ id: 'm1', seq: 1 }),
      optimistic('c2'),
    ]
    const result = mergeMessages(current, [message({ id: 'm2', seq: 2 })])

    expect(result.map(m => m.id)).toEqual(['m1', 'm2', 'local:c2'])
  })

  test('US-002 AC5: refetchAfterSeq asks to refetch before the oldest in-flight message', () => {
    const messages: ChatMessageDto[] = [
      message({ id: 'm1', seq: 1, status: 'complete' }),
      message({ id: 'm2', seq: 2, status: 'streaming' }),
      message({ id: 'm3', seq: 3, status: 'pending' }),
    ]

    expect(refetchAfterSeq(messages)).toBe(1)
  })

  test('US-002 AC6: sessionLabel reports closing while the active job uploads', () => {
    expect(sessionLabel(thread({ activeJob: { id: 'j1', state: 'UPLOADING' }, session: null }))).toBe('closing')
  })

  test('US-002 AC7: composerState marks a non-creator as read-only even when no turn runs', () => {
    const t = thread({ sendRefusal: null })
    expect(composerState(t, [], { canSend: false })).toEqual({ canSend: false, reason: 'readOnly' })
  })

  test('US-005 AC-6: resolved send permission preserves the server refusal reason', () => {
    expect(composerState(thread({ sendRefusal: 'costCap' }), [], { canSend: true })).toEqual({ canSend: false, reason: 'costCap' })
  })

  // thread-steer US-007: the local running-turn send block is gone — a send during a turn steers it or waits.
  test('US-007 AC-1: resolved send permission lets a turn stream and keeps the composer open', () => {
    const messages: ChatMessageDto[] = [message({ id: 'm1', seq: 1, status: 'streaming' })]
    expect(composerState(thread({ sendRefusal: null }), messages, { canSend: true })).toEqual({ canSend: true, reason: null })
  })

  test('US-002 AC9: toolChipState reports unfinished for a tool entry that never resolved', () => {
    expect(toolChipState(toolEntry({ isError: null, decidedBy: null }), 'cancelled')).toBe('unfinished')
  })

  test('US-002: composerState lets the creator send when the API refusal is null and no turn runs', () => {
    expect(composerState(thread({ sendRefusal: null }), [], { canSend: true })).toEqual({ canSend: true, reason: null })
  })

  test('US-002: composerState puts the API refusal ahead of a running turn', () => {
    const t = thread({ sendRefusal: 'costCap' })
    const messages: ChatMessageDto[] = [message({ id: 'm1', seq: 1, status: 'streaming' })]

    expect(composerState(t, messages, { canSend: true })).toEqual({ canSend: false, reason: 'costCap' })
  })

  test('US-002: sessionLabel falls through to none when there is no session and no active job', () => {
    expect(sessionLabel(thread({ activeJob: null, session: null }))).toBe('none')
  })

  test('profile is the decision maker, never proof of denial', () => {
    expect(toolChipState(toolEntry({ isError: false, decidedBy: 'profile', decision: 'allow' }), 'complete')).toBe('ok')
    expect(toolChipState(toolEntry({ isError: false, decidedBy: 'profile' }), 'complete')).toBe('ok')
  })

  test('US-002: toolChipState reports denied for explicit denial, even while streaming', () => {
    expect(toolChipState(toolEntry({ isError: null, decidedBy: 'profile', decision: 'deny' }), 'streaming')).toBe('denied')
  })

  test('US-002: mergeMessages lets an incoming snapshot replace a complete message of the same id', () => {
    const current: ChatMessageDto[] = [message({ id: 'm1', seq: 1, status: 'complete', content: 'stale' })]
    const incoming: ChatMessageDto[] = [message({ id: 'm1', seq: 1, status: 'complete', content: 'fresh' })]

    expect(mergeMessages(current, incoming)).toEqual(incoming)
  })

  test('a delta received during the snapshot preserves its longer streaming text', () => {
    const current: ChatMessageDto[] = [message({ id: 'm1', seq: 1, status: 'streaming', content: 'Hello world' })]
    const incoming: ChatMessageDto[] = [message({ id: 'm1', seq: 1, status: 'streaming', content: 'Hello' })]

    const result = mergeMessages(current, incoming, { liveTextIds: new Set(['m1']) })
    expect(result).toHaveLength(1)
    expect(result[0].content).toBe('Hello world')
  })

  test('a corrected streaming snapshot replaces a longer, divergent local round', () => {
    const current = message({ id: 'm1', status: 'streaming', content: 'discarded reasoning' })
    const corrected = message({ id: 'm1', status: 'streaming', content: 'new round' })
    expect(mergeMessages([current], [corrected])).toEqual([corrected])
  })

  test('US-002: a stale page adds messages the transcript does not hold yet', () => {
    const current: ChatMessageDto[] = [message({ id: 'm2', seq: 2, status: 'complete', content: 'Final response' })]
    const incoming: ChatMessageDto[] = [
      message({ id: 'm1', seq: 1, status: 'complete', content: 'Intro' }),
      message({ id: 'm2', seq: 2, status: 'streaming', content: 'Partial response' }),
    ]

    const result = mergeMessages(current, incoming, { staleIds: new Set(['m2']) })

    expect(result.map(item => item.id)).toEqual(['m1', 'm2'])
    expect(result.find(item => item.id === 'm2')).toEqual(current[0])
  })

  test('US-002: a stale page keeps the text applied through deltas for a message it repeats', () => {
    const current: ChatMessageDto[] = [message({ id: 'm1', seq: 1, status: 'streaming', content: 'Hello' })]
    const incoming: ChatMessageDto[] = [message({ id: 'm1', seq: 1, status: 'streaming', content: 'He' })]

    expect(mergeMessages(current, incoming, { staleIds: new Set(['m1']) })[0].content).toBe('Hello')
  })

  test('US-002: a stale page still replaces the optimistic echo the server has recorded', () => {
    const sent = message({ id: 'm5', seq: 5, clientMessageId: 'c1', status: 'pending', role: 'user' })

    expect(mergeMessages([optimistic('c1')], [sent], { staleIds: new Set(['m5']) })).toEqual([sent])
  })

  test('US-002: isTurnRunning is true while any message is pending or streaming', () => {
    expect(isTurnRunning([message({ id: 'm1', seq: 1, status: 'pending' })])).toBe(true)
    expect(isTurnRunning([message({ id: 'm1', seq: 1, status: 'streaming' })])).toBe(true)
    expect(isTurnRunning([message({ id: 'm1', seq: 1, status: 'complete' })])).toBe(false)
    expect(isTurnRunning([])).toBe(false)
  })

  test('US-002: newClientMessageId returns a fresh id matching the clientMessageId format', () => {
    const a = newClientMessageId()
    const b = newClientMessageId()

    expect(a).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(b).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(a).not.toBe(b)
  })

  test('US-003 AC-3: an ACP thread with zero cost and positive usage is unmetered', () => {
    expect(isUnmeteredThread({
      backend: { kind: 'acp', agent: 'codex' },
      costUsd: '0',
      tokens: { input: 800, output: 76, cacheRead: 0, cacheWrite: 0 },
    })).toBe(true)
  })

  test('US-003 AC-4: metered, missing, zero-use and malformed-cost ACP threads are not unmetered', () => {
    const acp = { backend: { kind: 'acp' as const, agent: 'codex' as const }, tokens: { input: 800, output: 76, cacheRead: 0, cacheWrite: 0 } }
    expect(isUnmeteredThread({ ...acp, costUsd: '0.12' })).toBe(false)
    expect(isUnmeteredThread({ ...acp, costUsd: '0', tokens: null })).toBe(false)
    expect(isUnmeteredThread({ ...acp, costUsd: '0', tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })).toBe(false)
    expect(isUnmeteredThread({ ...acp, costUsd: 'abc' })).toBe(false)
  })

  test('US-003 AC-5: a native thread is never unmetered', () => {
    expect(isUnmeteredThread({
      backend: { kind: 'native' }, costUsd: '0',
      tokens: { input: 800, output: 76, cacheRead: 0, cacheWrite: 0 },
    })).toBe(false)
  })

  test('US-003 AC-9: both locale bundles contain the unmetered label and hint', () => {
    for (const locale of ['en', 'zh']) {
      const bundle = JSON.parse(readFileSync(resolve(__dirname, `../../i18n/locales/${locale}.json`), 'utf8')) as {
        fleet?: { threads?: { detail?: { unmetered?: unknown; unmeteredHint?: unknown } } }
      }
      expect(typeof bundle.fleet?.threads?.detail?.unmetered).toBe('string')
      expect(bundle.fleet?.threads?.detail?.unmetered).not.toBe('')
      expect(typeof bundle.fleet?.threads?.detail?.unmeteredHint).toBe('string')
      expect(bundle.fleet?.threads?.detail?.unmeteredHint).not.toBe('')
    }
  })

  test('US-002: costText shows the thread money exactly as received through usd()', () => {
    expect(costText({ costUsd: '1.25', maxCostUsd: '5' })).toBe('$1.25 / $5')
    expect(costText({ costUsd: '0', maxCostUsd: '5' })).toBe('$0 / $5')
  })
})

describe('US-007 thread-steer: queued input in the thread view', () => {
  test('US-007 AC-2: composerState reports a full queued input as the refusal reason', () => {
    // `inputQueueFull` is a DTO-only refusal: the API never returns it from the send rules, but the detail DTO
    // carries it and the composer must render its copy in place of a send.
    expect(composerState(thread({ sendRefusal: 'inputQueueFull' }), [], { canSend: true }))
      .toEqual({ canSend: false, reason: 'inputQueueFull' })
  })

  test('US-007 AC-9: hasQueuedInput is true and isTurnRunning false when the only open message waits', () => {
    const messages: ChatMessageDto[] = [message({ id: 'm1', seq: 7, status: 'waiting' })]

    expect(hasQueuedInput(messages)).toBe(true)
    expect(isTurnRunning(messages)).toBe(false)
  })

  test('US-007: hasQueuedInput covers a steering message and no turn running', () => {
    expect(hasQueuedInput([message({ id: 'm1', seq: 2, status: 'steering' })])).toBe(true)
    expect(hasQueuedInput([message({ id: 'm1', seq: 2, status: 'steered' })])).toBe(false)
    expect(hasQueuedInput([message({ id: 'm1', seq: 2, status: 'discarded' })])).toBe(false)
    expect(hasQueuedInput([message({ id: 'm1', seq: 2, status: 'complete' })])).toBe(false)
    expect(hasQueuedInput([])).toBe(false)
  })

  /**
   * branch fix B5: the discard route is the send key at its discard variant, and the API re-checks the message's
   * author. These are the four answers the pages pass down.
   */
  test('B5: canDiscardMessage needs the any-row grant or the message\'s own author', () => {
    const waiting = message({ id: 'm2', seq: 2, role: 'user', status: 'waiting', authorUserId: 'u1' })

    expect(canDiscardMessage(waiting, { userId: 'u1', anyRow: true, ownRow: true })).toBe(true)
    expect(canDiscardMessage(waiting, { userId: 'u2', anyRow: true, ownRow: true })).toBe(true)
    expect(canDiscardMessage(waiting, { userId: 'u1', anyRow: false, ownRow: true })).toBe(true)
    expect(canDiscardMessage(waiting, { userId: 'u2', anyRow: false, ownRow: true })).toBe(false)
    expect(canDiscardMessage(waiting, { userId: 'u1', anyRow: false, ownRow: false })).toBe(false)
    expect(canDiscardMessage(waiting, { userId: null, anyRow: false, ownRow: true })).toBe(false)
    // Only a waiting message can be taken back, whatever the viewer holds.
    expect(canDiscardMessage({ ...waiting, status: 'steering' }, { userId: 'u1', anyRow: true, ownRow: true })).toBe(false)
    expect(canDiscardMessage({ ...waiting, status: 'complete' }, { userId: 'u1', anyRow: true, ownRow: true })).toBe(false)
  })

  test('US-007 AC-11: refetchAfterSeq starts before a waiting message', () => {
    const messages: ChatMessageDto[] = [
      message({ id: 'm1', seq: 3, status: 'complete' }),
      message({ id: 'm2', seq: 7, status: 'waiting' }),
    ]

    expect(refetchAfterSeq(messages)).toBe(6)
  })

  test('US-007: refetchAfterSeq starts before a steering message too', () => {
    const messages: ChatMessageDto[] = [
      message({ id: 'm1', seq: 2, status: 'complete' }),
      message({ id: 'm2', seq: 4, status: 'steering' }),
      message({ id: 'm3', seq: 5, status: 'waiting' }),
    ]

    expect(refetchAfterSeq(messages)).toBe(3)
  })
})