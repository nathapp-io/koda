import { afterEach, describe, expect, test } from '@jest/globals'
import { requestFingerprint, useHeldRequests } from '../../composables/useHeldRequests'

/** One key per test, released afterwards: the store is module state, so nothing may leak. */
const KEY = 'spec.held-requests'
const OTHER = 'spec.held-requests.other'

afterEach(() => {
  useHeldRequests().release(KEY)
  useHeldRequests().release(OTHER)
})

describe('requestFingerprint', () => {
  test('object key order does not change the fingerprint, at any depth', () => {
    expect(requestFingerprint({ a: 1, b: { c: 2, d: [3, { e: 4, f: 5 }] } }))
      .toBe(requestFingerprint({ b: { d: [3, { f: 5, e: 4 }], c: 2 }, a: 1 }))
  })

  test('array order, a changed value and a missing key all change the fingerprint', () => {
    expect(requestFingerprint([1, 2])).not.toBe(requestFingerprint([2, 1]))
    expect(requestFingerprint({ a: 1 })).not.toBe(requestFingerprint({ a: 2 }))
    expect(requestFingerprint({ a: 1 })).not.toBe(requestFingerprint({ a: 1, b: 1 }))
  })

  test('an empty payload fingerprints as empty JSON, so a no-argument action has a stable identity', () => {
    expect(requestFingerprint({})).toBe('{}')
    expect(requestFingerprint({})).toBe(requestFingerprint({}))
  })

  test('a field JSON would drop (undefined) does not change the fingerprint', () => {
    expect(requestFingerprint({ a: 1, b: undefined })).toBe(requestFingerprint({ a: 1 }))
  })
})

describe('useHeldRequests', () => {
  test('AC-1: a held request matches the fingerprint of structurally equal content', () => {
    useHeldRequests().hold(KEY, { requestId: 'r1', fingerprint: requestFingerprint({ a: 1, b: 2 }) })
    expect(useHeldRequests().isHeld(KEY, requestFingerprint({ b: 2, a: 1 }))).toBe(true)
  })

  test('AC-2: content that differs is not the held request', () => {
    useHeldRequests().hold(KEY, { requestId: 'r1', fingerprint: requestFingerprint({ a: 1, b: 2 }) })
    expect(useHeldRequests().isHeld(KEY, requestFingerprint({ a: 1, b: 3 }))).toBe(false)
  })

  test('AC-3: a hold is tab-scoped module state, visible from a second useHeldRequests() call', () => {
    useHeldRequests().hold(KEY, { requestId: 'r1', fingerprint: requestFingerprint({ a: 1 }) })
    expect(useHeldRequests().held(KEY)).toEqual({ requestId: 'r1', fingerprint: requestFingerprint({ a: 1 }) })
  })

  test('AC-4: after release nothing is held under that key, for any fingerprint', () => {
    const store = useHeldRequests()
    store.hold(KEY, { requestId: 'r1', fingerprint: requestFingerprint({ a: 1 }) })
    store.release(KEY)
    expect(store.held(KEY)).toBeNull()
    expect(store.isHeld(KEY, requestFingerprint({ a: 1 }))).toBe(false)
    expect(store.isHeld(KEY, requestFingerprint({}))).toBe(false)
  })

  test('keys are independent: one key holds while another releases', () => {
    const store = useHeldRequests()
    store.hold(KEY, { requestId: 'r1', fingerprint: requestFingerprint({}) })
    store.hold(OTHER, { requestId: 'r2', fingerprint: requestFingerprint({}) })
    store.release(KEY)
    expect(store.held(KEY)).toBeNull()
    expect(store.held(OTHER)).toEqual({ requestId: 'r2', fingerprint: requestFingerprint({}) })
  })

  test('an unknown key is never held, and releasing it is a no-op', () => {
    const store = useHeldRequests()
    store.release('spec.missing')
    expect(store.held('spec.missing')).toBeNull()
    expect(store.isHeld('spec.missing', requestFingerprint({}))).toBe(false)
  })

  test('holding again replaces the earlier request for that key', () => {
    const store = useHeldRequests()
    store.hold(KEY, { requestId: 'first', fingerprint: requestFingerprint({ a: 1 }) })
    store.hold(KEY, { requestId: 'second', fingerprint: requestFingerprint({ a: 2 }) })
    expect(store.held(KEY)).toEqual({ requestId: 'second', fingerprint: requestFingerprint({ a: 2 }) })
    expect(store.isHeld(KEY, requestFingerprint({ a: 1 }))).toBe(false)
  })

  test('a stored request is a copy: mutating the caller\'s object does not change the hold', () => {
    const store = useHeldRequests()
    const request = { requestId: 'r1', fingerprint: requestFingerprint({}) }
    store.hold(KEY, request)
    request.requestId = 'tampered'
    expect(store.held(KEY)?.requestId).toBe('r1')
  })

  test('F1: a name inherited from Object.prototype is not a held request', () => {
    const store = useHeldRequests()
    store.hold(KEY, { requestId: 'r1', fingerprint: requestFingerprint({}) })
    for (const key of ['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf']) {
      expect(store.held(key)).toBeNull()
      expect(store.isHeld(key, requestFingerprint({}))).toBe(false)
      store.release(key)
    }
    // Releasing an inherited name leaves every real hold alone.
    expect(store.held(KEY)).toEqual({ requestId: 'r1', fingerprint: requestFingerprint({}) })
  })
})
