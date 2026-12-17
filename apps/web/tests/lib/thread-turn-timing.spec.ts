import { describe, expect, test } from '@jest/globals'
import { formatTurnSeconds, turnActivity, turnTiming } from '~/lib/thread-view'
import type { ChatMessageDto } from '~/lib/thread-types'

const message = (overrides: Partial<ChatMessageDto> = {}): ChatMessageDto => ({
  id: 'm1', seq: 1, jobId: null, turnId: null, role: 'assistant', authorUserId: null,
  clientMessageId: null, content: '', toolSummary: null, status: 'complete', errorReason: null,
  usage: null, costUsd: null, costSource: null, createdAt: '2026-12-17T10:00:00.000Z', ...overrides,
})

describe('turnTiming', () => {
  test('AC-1: derives first-text and total seconds independently from createdAt', () => {
    expect(turnTiming(message({ firstTextAt: '2026-12-17T10:00:03.200Z', turnEndedAt: '2026-12-17T10:00:41.000Z' })))
      .toEqual({ firstTextSeconds: 3.2, totalSeconds: 41 })
  })
  test('AC-2: returns total timing for a tool-only turn', () => {
    expect(turnTiming(message({ firstTextAt: null, turnEndedAt: '2026-12-17T10:00:41.000Z' })))
      .toEqual({ firstTextSeconds: null, totalSeconds: 41 })
  })
  test('AC-3: suppresses absent timings and non-assistant rows', () => {
    expect(turnTiming(message())).toBeNull()
    expect(turnTiming(message({ firstTextAt: null, turnEndedAt: null }))).toBeNull()
    expect(turnTiming(message({ role: 'user', firstTextAt: '2026-12-17T10:00:03.200Z' }))).toBeNull()
    expect(turnTiming(message({ role: 'system', turnEndedAt: '2026-12-17T10:00:41.000Z' }))).toBeNull()
  })
  test('AC-6: a failed turn without turn_end shows only available first-text time', () => {
    expect(turnTiming(message({ status: 'errored', firstTextAt: '2026-12-17T10:00:03.200Z', turnEndedAt: null })))
      .toEqual({ firstTextSeconds: 3.2, totalSeconds: null })
  })
})

describe('formatTurnSeconds', () => {
  test('AC-4: rounds tenths below ten and whole seconds from ten upward', () => {
    expect(formatTurnSeconds(3.24)).toBe('3.2')
    expect(formatTurnSeconds(41.4)).toBe('41')
    expect(formatTurnSeconds(9.96)).toBe('10')
  })
})

describe('US-002 locale copy', () => {
  test('AC-14: both locale files define distinct translations for all timing and activity messages', () => {
    const en = require('../../i18n/locales/en.json') as Record<string, unknown>
    const zh = require('../../i18n/locales/zh.json') as Record<string, unknown>
    const lookup = (tree: Record<string, unknown>, path: string): unknown => path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], tree)
    const keys = [
      'fleet.threads.message.timing.both', 'fleet.threads.message.timing.firstOnly',
      'fleet.threads.message.timing.totalOnly', 'fleet.threads.activity.starting', 'fleet.threads.activity.working',
    ]
    for (const key of keys) {
      expect(typeof lookup(en, key)).toBe('string')
      expect(typeof lookup(zh, key)).toBe('string')
      expect(lookup(zh, key)).not.toBe(lookup(en, key))
    }
  })
})

describe('turnActivity', () => {
  test('AC-8: any pending user message means starting, including older pending entries', () => {
    expect(turnActivity([message({ role: 'user', status: 'pending', seq: 1 }), message({ seq: 2, status: 'complete' })])).toBe('starting')
  })
  test('AC-9: an empty latest streaming assistant means working', () => {
    expect(turnActivity([message({ role: 'assistant', seq: 4, status: 'streaming', content: '' })])).toBe('working')
  })
  test('AC-10: no activity after text, completion, or with no messages', () => {
    expect(turnActivity([message({ status: 'streaming', content: 'hello' })])).toBeNull()
    expect(turnActivity([message({ role: 'user' }), message({ seq: 2, status: 'complete' })])).toBeNull()
    expect(turnActivity([])).toBeNull()
  })
  test('AC-11: steering and waiting user rows do not override assistant activity', () => {
    const reply = message({ seq: 2, status: 'streaming' })
    expect(turnActivity([message({ role: 'user', status: 'steering' }), reply])).toBe('working')
    expect(turnActivity([message({ role: 'user', status: 'waiting' }), message({ seq: 2, status: 'complete' })])).toBeNull()
  })
})
