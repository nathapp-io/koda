import { describe, expect, test } from '@jest/globals'
import {
  LIVE_MUX_PATH,
  MAX_MUX_CHANNELS,
  MUX_CLOSED,
  MUX_OPEN,
  muxEventName,
  muxUrl,
  parseMuxChannels,
} from '~/lib/live-mux-contract'

describe('live mux request contract', () => {
  test("AC-1: muxUrl sorts, de-duplicates, and encodes channels", () => {
    expect(muxUrl(['project:web', 'me', 'project:web'])).toBe('/api/live?channel=me&channel=project%3Aweb')
  })

  test('AC-2: muxUrl encodes thread channels', () => {
    expect(muxUrl(['thread:web:th1'])).toBe('/api/live?channel=thread%3Aweb%3Ath1')
  })

  test('AC-3: muxEventName prefixes regular event names with a channel', () => {
    expect(muxEventName('thread:web:th1', 'ready')).toBe('thread:web:th1/ready')
  })

  test('AC-4: muxEventName builds an open control event name', () => {
    expect(muxEventName('me', MUX_OPEN)).toBe('me/@open')
  })

  test('AC-5: muxEventName builds a closed control event name', () => {
    expect(muxEventName('me', MUX_CLOSED)).toBe('me/@closed')
  })

  test("AC-6: parseMuxChannels sorts and de-duplicates an array", () => {
    expect(parseMuxChannels(['project:web', 'me', 'me'])).toEqual({ kind: 'ok', channels: ['me', 'project:web'] })
  })

  test('AC-7: parseMuxChannels accepts one string channel', () => {
    expect(parseMuxChannels('me')).toEqual({ kind: 'ok', channels: ['me'] })
  })

  test('AC-8: parseMuxChannels rejects an absent channel', () => {
    expect(parseMuxChannels(undefined)).toEqual({ kind: 'error', status: 400, body: 'no live channel' })
  })

  test('AC-9: parseMuxChannels rejects an empty channel list', () => {
    expect(parseMuxChannels([])).toEqual({ kind: 'error', status: 400, body: 'no live channel' })
  })

  test('AC-10: parseMuxChannels rejects an empty value in an array', () => {
    expect(parseMuxChannels([''])).toEqual({ kind: 'error', status: 400, body: 'invalid live channel' })
  })

  test('AC-11: parseMuxChannels rejects an invalid channel', () => {
    expect(parseMuxChannels(['me', 'project:Bad Slug'])).toEqual({ kind: 'error', status: 400, body: 'invalid live channel' })
  })

  test('AC-12: parseMuxChannels rejects more than six distinct valid channels', () => {
    expect(parseMuxChannels(['me', 'project:p1', 'project:p2', 'project:p3', 'project:p4', 'project:p5', 'project:p6'])).toEqual({
      kind: 'error',
      status: 400,
      body: 'too many live channels',
    })
  })

  test('AC-13: parseMuxChannels validates before checking the distinct-channel limit', () => {
    expect(parseMuxChannels(['me', 'project:p1', 'project:p2', 'project:p3', 'project:p4', 'project:p5', 'project:Bad Slug'])).toEqual({
      kind: 'error',
      status: 400,
      body: 'invalid live channel',
    })
  })

  test('AC-14: parseMuxChannels accepts six distinct valid channels sorted', () => {
    expect(parseMuxChannels(['project:p1', 'project:p2', 'project:p3', 'project:p4', 'project:p5', 'project:p6'])).toEqual({
      kind: 'ok',
      channels: ['project:p1', 'project:p2', 'project:p3', 'project:p4', 'project:p5', 'project:p6'],
    })
  })

  test('AC-15: parseMuxChannels rejects an empty string query value', () => {
    expect(parseMuxChannels('')).toEqual({ kind: 'error', status: 400, body: 'invalid live channel' })
  })

  test('exports the shared route and channel limit constants', () => {
    expect(LIVE_MUX_PATH).toBe('/api/live')
    expect(MAX_MUX_CHANNELS).toBe(6)
  })
})
