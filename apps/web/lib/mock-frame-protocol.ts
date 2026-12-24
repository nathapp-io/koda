/**
 * The `postMessage` protocol between the mock page and koda's script inside the frame. The mock's own script shares
 * that frame and can post anything, so every message from it goes through `parseFrameMessage`.
 *
 * The anchor rules mirror `parseAnchor` in the API's `apps/api/src/fleet/mocks/mock-comment-rules.ts`, and must never
 * be looser: the server must not have to refuse what the page accepted.
 */
import type { MockAnchor, MockCommentDto } from './mock-comment-types'

export const MOCK_PROTOCOL_VERSION = 1

export const MOCK_MESSAGE = {
  /** Page to frame. */
  mode: 'mode',
  pins: 'pins',
  restoreScroll: 'restoreScroll',
  /** Frame to page. */
  ready: 'ready',
  pick: 'pick',
  pin: 'pin',
  placed: 'placed',
  scroll: 'scroll',
} as const

export const MAX_PINS = 500
/** The largest scroll offset either side may name. */
export const SCROLL_MAX = 10_000_000
const SCROLLS_PER_SECOND = 10

export interface ScrollPosition {
  x: number
  y: number
}

/** A pin as the frame gets it: where to draw it and its number, nothing about the comment. */
export interface PagePin {
  n: number
  mockElementId?: string
  selector: string
  x: number
  y: number
  hot: boolean
}

export type PageMessage =
  | { koda: typeof MOCK_PROTOCOL_VERSION; type: typeof MOCK_MESSAGE.mode; commenting: boolean }
  | { koda: typeof MOCK_PROTOCOL_VERSION; type: typeof MOCK_MESSAGE.pins; pins: PagePin[] }
  | ({ koda: typeof MOCK_PROTOCOL_VERSION; type: typeof MOCK_MESSAGE.restoreScroll } & ScrollPosition)

export type FrameMessage =
  | { koda: typeof MOCK_PROTOCOL_VERSION; type: typeof MOCK_MESSAGE.ready }
  | { koda: typeof MOCK_PROTOCOL_VERSION; type: typeof MOCK_MESSAGE.pick; anchor: MockAnchor }
  | { koda: typeof MOCK_PROTOCOL_VERSION; type: typeof MOCK_MESSAGE.pin; n: number }
  | { koda: typeof MOCK_PROTOCOL_VERSION; type: typeof MOCK_MESSAGE.placed; missing: number[] }
  | ({ koda: typeof MOCK_PROTOCOL_VERSION; type: typeof MOCK_MESSAGE.scroll } & ScrollPosition)

const SELECTOR_MAX = 500
const TEXT_MAX = 80
const ELEMENT_ID_MAX = 64
const FRAME_WIDTH_MAX = 10000

const ELEMENT_ID = /^[A-Za-z0-9_.:-]+$/
/** `body`, then up to 30 `tag:nth-of-type(n)` steps. */
const SELECTOR = /^body(?: > [A-Za-z][A-Za-z0-9-]{0,63}:nth-of-type\([1-9][0-9]{0,4}\)){0,30}$/
const CONTROL_OR_LINE_SEPARATOR = /[\p{Cc}\u2028\u2029]/u
/** What cannot be seen or reorders what is seen. The joiners and presentation selectors stay: emoji need them. */
const INVISIBLE
  = /(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cs}\uFFF9-\uFFFB]/u

const ANCHOR_KEYS = ['mockElementId', 'selector', 'text', 'x', 'y', 'frameWidth'] as const

/**
 * A copy of a plain object that has no key outside `keys`, or null. Each value is read once, so what is checked is
 * what is returned.
 */
function readRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const own = Reflect.ownKeys(value)
  if (!own.every((key): key is string => typeof key === 'string' && keys.includes(key))) return null
  const source = value as Record<string, unknown>
  return Object.fromEntries(own.map(key => [key, source[key]]))
}

function isIntegerWithin(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
}

function isFraction(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1
}

function isScrollOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= SCROLL_MAX
}

/** A string of at most `max` characters that matches. The length is checked first, so no pattern sees a huge one. */
function isMatch(value: unknown, max: number, pattern: RegExp): value is string {
  return typeof value === 'string' && value.length <= max && pattern.test(value)
}

function isAnchorText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= TEXT_MAX
    && !CONTROL_OR_LINE_SEPARATOR.test(value) && !INVISIBLE.test(value)
}

function parsePickedAnchor(raw: unknown): MockAnchor | null {
  const record = readRecord(raw, ANCHOR_KEYS)
  if (!record) return null
  const { mockElementId, selector, text, x, y, frameWidth } = record
  if (mockElementId !== undefined && !isMatch(mockElementId, ELEMENT_ID_MAX, ELEMENT_ID)) return null
  if (!isMatch(selector, SELECTOR_MAX, SELECTOR) || !isAnchorText(text)) return null
  if (!isFraction(x) || !isFraction(y) || !isIntegerWithin(frameWidth, FRAME_WIDTH_MAX)) return null
  return { ...(mockElementId === undefined ? {} : { mockElementId }), selector, text, x, y, frameWidth }
}

/** At most `MAX_PINS` different pin numbers, or null. */
function parseMissing(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null
  const length = raw.length
  if (length > MAX_PINS) return null
  // Not `map` or `every`: both skip holes.
  const numbers = Array.from({ length }, (_, index): unknown => raw[index])
  if (!numbers.every((n): n is number => isIntegerWithin(n, MAX_PINS))) return null
  return new Set(numbers).size === length ? numbers : null
}

function parseKnownMessage(data: unknown): FrameMessage | null {
  const record = readRecord(data, ['koda', 'type', 'anchor', 'n', 'missing', 'x', 'y'])
  if (!record || record.koda !== MOCK_PROTOCOL_VERSION) return null
  const { type, anchor, n, missing, x, y } = record
  const koda = MOCK_PROTOCOL_VERSION
  const hasOnly = (...fields: string[]): boolean =>
    Object.keys(record).every(key => key === 'koda' || key === 'type' || fields.includes(key))

  switch (type) {
    case MOCK_MESSAGE.ready:
      return hasOnly() ? { koda, type } : null
    case MOCK_MESSAGE.pick: {
      const picked = hasOnly('anchor') ? parsePickedAnchor(anchor) : null
      return picked ? { koda, type, anchor: picked } : null
    }
    case MOCK_MESSAGE.pin:
      return hasOnly('n') && isIntegerWithin(n, MAX_PINS) ? { koda, type, n } : null
    case MOCK_MESSAGE.placed: {
      const numbers = hasOnly('missing') ? parseMissing(missing) : null
      return numbers ? { koda, type, missing: numbers } : null
    }
    /*
     * The mock's script can forge this. All such a number ever decides is where that same mock's own next version is
     * scrolled to; the page must use it for nothing else (no layout, no storage, no request).
     */
    case MOCK_MESSAGE.scroll:
      return hasOnly('x', 'y') && isScrollOffset(x) && isScrollOffset(y) ? { koda, type, x, y } : null
    default:
      return null
  }
}

/** A new object holding one of the five messages the frame may send, or null. Never throws. */
export function parseFrameMessage(data: unknown): FrameMessage | null {
  try {
    return parseKnownMessage(data)
  }
  catch {
    // Hostile input, such as a getter or a proxy trap that throws: it is not a message.
    return null
  }
}

/**
 * The gate for `scroll` messages: at most `SCROLLS_PER_SECOND` in any second. `times` holds when the last ones were
 * let through. Returns the new list, or null when this one is to be dropped.
 */
export function admitScroll(times: readonly number[], now: number): number[] | null {
  const oldest = times[times.length - SCROLLS_PER_SECOND]
  if (oldest !== undefined && now - oldest < 1000) return null
  return [...times.slice(1 - SCROLLS_PER_SECOND), now]
}

/** The pins of the open, anchored top-level comments, numbered from 1 in the order given, and each comment's number. */
export function pinsFor(
  comments: MockCommentDto[],
  hotId: string | null,
): { pins: PagePin[]; numberOf: Map<string, number> } {
  const pinned = comments
    .flatMap(({ id, parentId, deleted, resolvedAt, anchor }) =>
      parentId === null && !deleted && resolvedAt === null && anchor ? [{ id, anchor }] : [])
    .slice(0, MAX_PINS)
  const pins = pinned.map(({ id, anchor: { mockElementId, selector, x, y } }, index): PagePin => ({
    n: index + 1,
    ...(mockElementId ? { mockElementId } : {}),
    selector,
    x,
    y,
    hot: id === hotId,
  }))
  return { pins, numberOf: new Map(pinned.map(({ id }, index) => [id, index + 1])) }
}
