import { describe, expect, it } from '@jest/globals'
import type { MockAnchor, MockCommentDto } from '~/lib/mock-comment-types'
import { admitScroll, MAX_PINS, MOCK_MESSAGE, MOCK_PROTOCOL_VERSION, parseFrameMessage, pinsFor } from '~/lib/mock-frame-protocol'

const anchor = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  selector: 'body > main:nth-of-type(1) > button:nth-of-type(2)',
  text: 'Send',
  x: 0.5,
  y: 0.25,
  frameWidth: 390,
  ...over,
})

const pick = (over: Record<string, unknown> = {}) => ({ koda: 1, type: 'pick', anchor: anchor(over) })
const steps = (count: number) => `body${' > p:nth-of-type(1)'.repeat(count)}`
const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1)

describe('constants', () => {
  it('pins the protocol version, the message names and the pin limit', () => {
    expect(MOCK_PROTOCOL_VERSION).toBe(1)
    expect(MOCK_MESSAGE).toEqual({
      mode: 'mode', pins: 'pins', ready: 'ready', pick: 'pick', pin: 'pin', placed: 'placed',
      scroll: 'scroll', restoreScroll: 'restoreScroll',
    })
    expect(MAX_PINS).toBe(500)
  })
})

describe('parseFrameMessage accepts', () => {
  it.each([
    ['ready', { koda: 1, type: 'ready' }],
    ['pick', pick()],
    ['pick with an element id', pick({ mockElementId: 'row.send:1_a-b' })],
    ['pick with a 64-character element id', pick({ mockElementId: 'a'.repeat(64) })],
    ['pick on the body itself', pick({ selector: 'body', text: '' })],
    // 26 of the shortest steps are all that fit in 500 characters, so the limit of 30 steps is never the first to bite.
    ['pick with 26 steps', pick({ selector: steps(26) })],
    ['pick with 80 characters of text', pick({ text: 'a'.repeat(80) })],
    ['pick at the edges', pick({ x: 0, y: 1, frameWidth: 10000 })],
    ['pick at width 1', pick({ frameWidth: 1 })],
    ['pin 1', { koda: 1, type: 'pin', n: 1 }],
    ['pin 500', { koda: 1, type: 'pin', n: 500 }],
    ['placed with none missing', { koda: 1, type: 'placed', missing: [] }],
    ['placed with 500 missing', { koda: 1, type: 'placed', missing: range(500) }],
    ['scroll at the top', { koda: 1, type: 'scroll', x: 0, y: 0 }],
    ['scroll at the maximum', { koda: 1, type: 'scroll', x: 10_000_000, y: 10_000_000 }],
  ])('%s', (_label, message) => {
    expect(parseFrameMessage(message)).toEqual(message)
  })

  it.each([
    ['zero-width joiners', 'a\u{200C}b\u{200D}c'],
    ['presentation selectors', '\u{2764}\u{FE0F} \u{2764}\u{FE0E}'],
    ['a paired surrogate', '\u{1F600}'],
    ['Chinese', '\u{53D1}\u{9001}'],
  ])('text with %s', (_label, text) => {
    expect(parseFrameMessage(pick({ text }))).toEqual(pick({ text }))
  })

  it('an object with no prototype', () => {
    const message = Object.assign(Object.create(null), { koda: 1, type: 'ready' })
    expect(parseFrameMessage(message)).toEqual({ koda: 1, type: 'ready' })
  })

  it('a pick whose element id is undefined, leaving the key out', () => {
    const parsed = parseFrameMessage(pick({ mockElementId: undefined }))
    expect(parsed).toEqual(pick())
    expect(parsed?.type === 'pick' && Object.keys(parsed.anchor)).toEqual(['selector', 'text', 'x', 'y', 'frameWidth'])
  })

  it('returns new objects and arrays with only the known keys', () => {
    const message = pick()
    const parsed = parseFrameMessage(message)
    expect(parsed).not.toBe(message)
    expect(parsed?.type === 'pick' && parsed.anchor).not.toBe(message.anchor)
    expect(Object.keys(parsed ?? {})).toEqual(['koda', 'type', 'anchor'])

    const missing = [2, 1]
    const placed = parseFrameMessage({ koda: 1, type: 'placed', missing })
    expect(placed?.type === 'placed' && placed.missing).not.toBe(missing)
    expect(placed).toEqual({ koda: 1, type: 'placed', missing: [2, 1] })
  })

  it('reads each field once, so a getter cannot change its answer after the check', () => {
    let reads = 0
    const hostile = { koda: 1, type: 'pin', get n() { reads += 1; return reads === 1 ? 3 : 9999 } }
    expect(parseFrameMessage(hostile)).toEqual({ koda: 1, type: 'pin', n: 3 })
    expect(reads).toBe(1)
  })
})

describe('parseFrameMessage refuses', () => {
  class Ready {
    koda = 1
    type = 'ready'
  }

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', '{"koda":1,"type":"ready"}'],
    ['a number', 1],
    ['an array', [{ koda: 1, type: 'ready' }]],
    ['a class instance', new Ready()],
    ['no koda', { type: 'ready' }],
    ['koda 2', { koda: 2, type: 'ready' }],
    ['koda as a string', { koda: '1', type: 'ready' }],
    ['no type', { koda: 1 }],
    ['an unknown type', { koda: 1, type: 'open' }],
    ['a type the page sends', { koda: 1, type: 'mode', commenting: true }],
    ['an inherited property name as type', { koda: 1, type: 'toString' }],
    ['an extra key', { koda: 1, type: 'ready', extra: 1 }],
    ['an extra symbol key', { koda: 1, type: 'ready', [Symbol('extra')]: 1 }],
    ['a key of another message', { koda: 1, type: 'pin', n: 1, missing: [] }],
    ['an extra key beside a pick', { ...pick(), body: 'x' }],
    ['a pick without an anchor', { koda: 1, type: 'pick' }],
    ['a null anchor', { koda: 1, type: 'pick', anchor: null }],
    ['a pin without n', { koda: 1, type: 'pin' }],
    ['pin 0', { koda: 1, type: 'pin', n: 0 }],
    ['pin 501', { koda: 1, type: 'pin', n: 501 }],
    ['pin 1.5', { koda: 1, type: 'pin', n: 1.5 }],
    ['pin as a string', { koda: 1, type: 'pin', n: '1' }],
    ['placed without missing', { koda: 1, type: 'placed' }],
    ['missing not an array', { koda: 1, type: 'placed', missing: { 0: 1, length: 1 } }],
    ['501 missing', { koda: 1, type: 'placed', missing: range(501) }],
    ['a duplicate in missing', { koda: 1, type: 'placed', missing: [1, 1] }],
    ['0 in missing', { koda: 1, type: 'placed', missing: [0] }],
    ['501 in missing', { koda: 1, type: 'placed', missing: [501] }],
    ['a fraction in missing', { koda: 1, type: 'placed', missing: [1.5] }],
    ['a hole in missing', { koda: 1, type: 'placed', missing: new Array(2) }],
    ['a negative scroll', { koda: 1, type: 'scroll', x: 0, y: -1 }],
    ['a fractional scroll', { koda: 1, type: 'scroll', x: 0.5, y: 0 }],
    ['a scroll above the maximum', { koda: 1, type: 'scroll', x: 0, y: 10_000_001 }],
    ['a scroll as a string', { koda: 1, type: 'scroll', x: '1', y: 0 }],
    ['a scroll as NaN', { koda: 1, type: 'scroll', x: 0, y: Number.NaN }],
    ['an infinite scroll', { koda: 1, type: 'scroll', x: Number.POSITIVE_INFINITY, y: 0 }],
    ['a scroll with an extra key', { koda: 1, type: 'scroll', x: 0, y: 0, z: 0 }],
    ['a scroll with a key of another message', { koda: 1, type: 'scroll', x: 0, y: 0, n: 1 }],
    ['a scroll without y', { koda: 1, type: 'scroll', x: 0 }],
    ['a scroll without x', { koda: 1, type: 'scroll', y: 0 }],
    ['a pin with a scroll key', { koda: 1, type: 'pin', n: 1, x: 0 }],
    ['the restore the page sends', { koda: 1, type: 'restoreScroll', x: 0, y: 0 }],
  ])('%s', (_label, message) => {
    expect(parseFrameMessage(message)).toBeNull()
  })

  it.each<[string, Record<string, unknown>]>([
    ['an unknown anchor key', { html: '<b>' }],
    ['an empty element id', { mockElementId: '' }],
    ['a 65-character element id', { mockElementId: 'a'.repeat(65) }],
    ['an element id with a space', { mockElementId: 'a b' }],
    ['a null element id', { mockElementId: null }],
    ['no selector', { selector: undefined }],
    ['an empty selector', { selector: '' }],
    ['a selector with 31 steps', { selector: steps(31) }],
    ['a selector without the body root', { selector: 'main:nth-of-type(1)' }],
    ['a selector with a newline', { selector: 'body >\nmain:nth-of-type(1)' }],
    ['a selector with a trailing newline', { selector: 'body\n' }],
    ['a selector with position 0', { selector: 'body > div:nth-of-type(0)' }],
    ['a selector with a six-digit position', { selector: 'body > div:nth-of-type(100000)' }],
    ['a selector with a 65-character tag', { selector: `body > ${'a'.repeat(65)}:nth-of-type(1)` }],
    ['a selector over 500 characters', { selector: `body${` > ${'a'.repeat(30)}:nth-of-type(1)`.repeat(12)}` }],
    ['no text', { text: undefined }],
    ['81 characters of text', { text: 'a'.repeat(81) }],
    ['text with a newline', { text: 'a\nb' }],
    ['text with a null character', { text: 'a\u{0}b' }],
    ['text with a C1 control', { text: 'a\u{85}b' }],
    ['text with a line separator', { text: 'a\u{2028}b' }],
    ['text with a paragraph separator', { text: 'a\u{2029}b' }],
    ['text with a bidi override', { text: 'a\u{202E}b' }],
    ['text with a tag character', { text: 'a\u{E0041}b' }],
    ['text with a zero-width space', { text: 'a\u{200B}b' }],
    ['text with a lone high surrogate', { text: 'a\u{D800}b' }],
    ['text with a lone low surrogate', { text: 'a\u{DC00}' }],
    ['text with an annotation mark', { text: 'a\u{FFF9}b' }],
    ['x of 2', { x: 2 }],
    ['a negative y', { y: -0.1 }],
    ['x as NaN', { x: Number.NaN }],
    ['y as infinity', { y: Number.POSITIVE_INFINITY }],
    ['x as a string', { x: '0.5' }],
    ['width 0', { frameWidth: 0 }],
    ['width 10001', { frameWidth: 10001 }],
    ['a fractional width', { frameWidth: 390.5 }],
  ])('a pick with %s', (_label, over) => {
    expect(parseFrameMessage(pick(over))).toBeNull()
  })

  const boom = (): never => {
    throw new Error('hostile')
  }
  const cyclic: Record<string, unknown> = { koda: 1, type: 'ready' }
  cyclic.self = cyclic
  const revoked = Proxy.revocable({}, {})
  revoked.revoke()

  it.each([
    ['a type getter that throws', { koda: 1, get type() { return boom() } }],
    ['an anchor getter that throws', { koda: 1, type: 'pick', anchor: { ...anchor(), get text() { return boom() } } }],
    ['a proxy whose traps throw', new Proxy({}, { getPrototypeOf: boom, ownKeys: boom, get: boom })],
    ['a revoked proxy', revoked.proxy],
    ['a missing array that throws', { koda: 1, type: 'placed', missing: new Proxy([1], { get: boom }) }],
    ['a cyclic structure', cyclic],
    ['a cyclic anchor', { koda: 1, type: 'pick', anchor: anchor({ text: cyclic }) }],
  ])('%s, without throwing', (_label, message) => {
    expect(parseFrameMessage(message)).toBeNull()
  })

  it.each(['selector', 'text', 'mockElementId'])('a huge %s, fast', (field) => {
    const message = pick({ [field]: 'a'.repeat(5_000_000) })
    const started = performance.now()
    expect(parseFrameMessage(message)).toBeNull()
    expect(performance.now() - started).toBeLessThan(50)
  })
})

describe('admitScroll', () => {
  const admitted = (times: number[]): number[] => {
    let kept: readonly number[] = []
    return times.filter((at) => {
      const next = admitScroll(kept, at)
      if (next) kept = next
      return next !== null
    })
  }

  it('takes ten in any second and drops the rest', () => {
    const flood = Array.from({ length: 3000 }, (_, index) => index)
    expect(admitted(flood)).toEqual([...range(10).map(n => n - 1), ...range(10).map(n => 999 + n),
      ...range(10).map(n => 1999 + n)])
  })

  it('takes every one of a sender that keeps under the limit', () => {
    const steady = Array.from({ length: 100 }, (_, index) => index * 110)
    expect(admitted(steady)).toEqual(steady)
  })

  it('keeps at most ten times and does not change what it was given', () => {
    const before = range(10)
    expect(admitScroll(before, 5000)).toEqual([...range(9).map(n => n + 1), 5000])
    expect(before).toEqual(range(10))
  })
})

describe('pinsFor', () => {
  const pinned: MockAnchor = { selector: 'body', text: 'secret text', x: 0.1, y: 0.2, frameWidth: 390 }
  const comment = (id: string, over: Partial<MockCommentDto> = {}): MockCommentDto => ({
    id,
    mockId: 'mk1',
    version: 1,
    parentId: null,
    author: { type: 'USER', id: 'u1', name: 'Mei' },
    body: 'move this',
    anchor: pinned,
    resolvedAt: null,
    resolvedBy: null,
    sentAt: null,
    createdAt: '2026-12-23T00:00:00.000Z',
    editedAt: null,
    deleted: false,
    replies: [],
    ...over,
  })

  it('numbers the open, anchored, top-level comments in list order', () => {
    const { pins, numberOf } = pinsFor([
      comment('c1'),
      comment('resolved', { resolvedAt: '2026-12-23T00:00:00.000Z' }),
      comment('deleted', { deleted: true }),
      comment('unanchored', { anchor: null }),
      comment('reply', { parentId: 'c1' }),
      comment('c2', { anchor: { ...pinned, mockElementId: 'send' }, replies: [comment('nested', { parentId: 'c2' })] }),
    ], 'c2')

    expect(pins).toEqual([
      { n: 1, selector: 'body', x: 0.1, y: 0.2, hot: false },
      { n: 2, mockElementId: 'send', selector: 'body', x: 0.1, y: 0.2, hot: true },
    ])
    expect([...numberOf]).toEqual([['c1', 1], ['c2', 2]])
  })

  it('puts no id, body, author or text in a pin', () => {
    const { pins } = pinsFor([comment('c1'), comment('c2', { anchor: { ...pinned, mockElementId: 'send' } })], null)
    expect(pins.map(pin => Object.keys(pin).sort())).toEqual([
      ['hot', 'n', 'selector', 'x', 'y'],
      ['hot', 'mockElementId', 'n', 'selector', 'x', 'y'],
    ])
    expect(pins.every(pin => !pin.hot)).toBe(true)
  })

  it(`makes at most ${MAX_PINS} pins`, () => {
    const { pins, numberOf } = pinsFor(range(MAX_PINS + 1).map(n => comment(`c${n}`)), null)
    expect(pins).toHaveLength(MAX_PINS)
    expect(numberOf.size).toBe(MAX_PINS)
  })

  it('makes none from no comments', () => {
    expect(pinsFor([], null)).toEqual({ pins: [], numberOf: new Map() })
  })
})
