import { shallowRef } from 'vue'

/**
 * Pending approval requests for this browser tab (web-ux-p1-fixes US-001).
 *
 * `ApprovalPendingFilter` answers a gated write with HTTP 202 and an `ApprovalRequestSummary`, so a
 * surface reports either the write's result or a request waiting for a decision. Its own copy (a toast
 * or a settled answer) then releases the hold.
 */
export interface HeldRequest {
  /** The approval request the gated write opened (`ApprovalRequestSummary.id`). */
  requestId: string
  /** `requestFingerprint` of the content that was submitted, so an unchanged repeat is recognisable. */
  fingerprint: string
}

/** `requestFingerprint` of the empty (or absent) payload: an action that submits nothing has one identity. */
const EMPTY_FINGERPRINT = '{}'

/**
 * A stable identity for the content a gated write would submit
 * (`RequestFingerprint(value)` in the brief): the JSON of `value` with every object's keys sorted, so
 * two structurally equal payloads produce the same string whatever order their keys were built in.
 * Arrays keep their order.
 */
export function requestFingerprint(value: unknown): string {
  if (value === undefined) return EMPTY_FINGERPRINT
  return JSON.stringify(sortKeys(value)) ?? EMPTY_FINGERPRINT
}

/** The JSON `JSON.stringify` would write, with object keys sorted recursively. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value === null || typeof value !== 'object') return value
  // A value with its own JSON form (a Date, say) is handed to JSON.stringify untouched, so its
  // serialization does not become the object's own keys.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, sortKeys(record[key])]))
}

/** One entry per hold key: `fleet.job.cancel:<jobId>`, `thread.message.send:<threadId>`, … */
type HeldRequests = Readonly<Record<string, HeldRequest>>

// One held request per key per tab. Module state, the same tab-scoped pattern as `useConfirm`: the
// store outlives unmounts and in-app navigation and does not survive a full reload. It is written
// only from event handlers, never during setup or SSR.
const state = shallowRef<HeldRequests>({})

export function useHeldRequests() {
  /**
   * The entry stored under `key`, or undefined. A key is only ever an own property of the map: a name
   * the object inherits from `Object.prototype` (`toString`, `constructor`, `__proto__`, …) is not a hold.
   */
  function own(key: string): HeldRequest | undefined {
    return Object.hasOwn(state.value, key) ? state.value[key] : undefined
  }

  /** The request held under `key`, or null when nothing is waiting under it. */
  function held(key: string): HeldRequest | null {
    return own(key) ?? null
  }

  /** Hold the pending request a gated write answered with. A repeat of the same key replaces it. */
  function hold(key: string, request: HeldRequest): void {
    state.value = { ...state.value, [key]: { requestId: request.requestId, fingerprint: request.fingerprint } }
  }

  /** Release the hold under `key`, restoring the action. Releasing an unheld key does nothing. */
  function release(key: string): void {
    if (!Object.hasOwn(state.value, key)) return
    const next: Record<string, HeldRequest> = { ...state.value }
    delete next[key]
    state.value = next
  }

  /** Is `fingerprint` the content of the request waiting under `key`? */
  function isHeld(key: string, fingerprint: string): boolean {
    const current = own(key)
    return current !== undefined && current.fingerprint === fingerprint
  }

  return { held, hold, release, isHeld }
}
