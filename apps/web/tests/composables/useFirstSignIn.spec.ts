/**
 * agent-accounts US-006: `useFirstSignIn` — re-read the created account until it has signed in once,
 * with a bound of its own instead of a push channel.
 *
 * The composable reads `useApi` as a Nuxt auto-import, so the spec installs it on globalThis the way
 * `tests/composables/use-agent-recheck.spec.ts` does. Every read is counted: "the poll stopped" is a
 * statement about requests, not about a ref.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import type { Ref } from 'vue'
import { FIRST_SIGN_IN_MAX_POLLS, FIRST_SIGN_IN_POLL_MS, useFirstSignIn } from '~/composables/useFirstSignIn'
import { mountSetup } from '../helpers/mount-sfc'

const g = globalThis as Record<string, unknown>

const SIGNED_IN = '2027-01-13T09:00:00.000Z'

/** One `GET /agents/:slug` answer; `lastUsedAt` is null until the key has been used once. */
const answer = (lastUsedAt: string | null): { lastUsedAt: string | null } => ({ lastUsedAt })

function install(get: jest.Mock): void {
  g.useApi = () => ({ $api: { get } })
}

/** Advances the fake clock by `ms` and drains every microtask the reads started. */
async function advance(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms)
}

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
  delete g.useApi
})

/** A slug that is set from the start, which is what the Key step passes once a key exists. */
const botSlug = (): Ref<string | null> => ref<string | null>('bot')

describe('the poll starts one interval after the slug arrives', () => {
  test('the first read happens after FIRST_SIGN_IN_POLL_MS, not immediately', async () => {
    const get = jest.fn(async () => answer(null))
    install(get)
    useFirstSignIn(botSlug())

    expect(FIRST_SIGN_IN_POLL_MS).toBe(5_000)
    expect(get).not.toHaveBeenCalled()

    await advance(FIRST_SIGN_IN_POLL_MS)

    expect(get.mock.calls).toEqual([['/agents/bot']])
  })

  test('a null slug polls nothing at all', async () => {
    const get = jest.fn(async () => answer(null))
    install(get)
    useFirstSignIn(ref<string | null>(null))

    await advance(FIRST_SIGN_IN_POLL_MS * 3)

    expect(get).not.toHaveBeenCalled()
  })
})

describe('AC-7: a signed-in account stops the poll', () => {
  test('a non-null lastUsedAt sets signedIn and requests no further poll', async () => {
    const get = jest.fn(async () => answer(SIGNED_IN))
    install(get)
    const { state } = useFirstSignIn(botSlug())
    expect(state.value).toBe('waiting')

    await advance(FIRST_SIGN_IN_POLL_MS)

    expect(state.value).toBe('signedIn')
    expect(get).toHaveBeenCalledTimes(1)

    await advance(FIRST_SIGN_IN_POLL_MS * 5)
    expect(get).toHaveBeenCalledTimes(1)
  })
})

describe('AC-8: a failed read is not shown and does not stop the poll', () => {
  test('a rejection keeps waiting and the next poll is still requested', async () => {
    const get = jest.fn(async () => { throw new Error('network down') })
    install(get)
    const { state } = useFirstSignIn(botSlug())

    await advance(FIRST_SIGN_IN_POLL_MS)
    expect([state.value, get.mock.calls.length]).toEqual(['waiting', 1])

    await advance(FIRST_SIGN_IN_POLL_MS)
    expect([state.value, get.mock.calls.length]).toEqual(['waiting', 2])
  })

  test('a rejection counts toward the maximum like any other read', async () => {
    // Every read fails: the bound is about reads, not about answers.
    const get = jest.fn(async () => { throw new Error('network down') })
    install(get)
    const { state } = useFirstSignIn(botSlug())

    await advance(FIRST_SIGN_IN_POLL_MS * FIRST_SIGN_IN_MAX_POLLS)

    expect([state.value, get.mock.calls.length]).toEqual(['stopped', FIRST_SIGN_IN_MAX_POLLS])
  })
})

describe('AC-9: the poll is bounded', () => {
  test('after FIRST_SIGN_IN_MAX_POLLS reads without a sign-in it stops for good', async () => {
    const get = jest.fn(async () => answer(null))
    install(get)
    const { state } = useFirstSignIn(botSlug())

    expect(FIRST_SIGN_IN_MAX_POLLS).toBe(120)
    // Exactly the bound: 120 reads, the last one an interval after the 119th.
    await advance(FIRST_SIGN_IN_POLL_MS * (FIRST_SIGN_IN_MAX_POLLS - 1))
    expect([state.value, get.mock.calls.length]).toEqual(['waiting', FIRST_SIGN_IN_MAX_POLLS - 1])

    await advance(FIRST_SIGN_IN_POLL_MS)
    expect([state.value, get.mock.calls.length]).toEqual(['stopped', FIRST_SIGN_IN_MAX_POLLS])

    await advance(FIRST_SIGN_IN_POLL_MS * 10)
    expect(get).toHaveBeenCalledTimes(FIRST_SIGN_IN_MAX_POLLS)
  })
})

describe('AC-10: restart after the bound', () => {
  test('restart sets waiting and reads again one interval later', async () => {
    const get = jest.fn(async () => answer(null))
    install(get)
    const { state, restart } = useFirstSignIn(botSlug())
    await advance(FIRST_SIGN_IN_POLL_MS * FIRST_SIGN_IN_MAX_POLLS)
    expect(state.value).toBe('stopped')

    restart()

    expect(state.value).toBe('waiting')
    expect(get).toHaveBeenCalledTimes(FIRST_SIGN_IN_MAX_POLLS)
    await advance(FIRST_SIGN_IN_POLL_MS)

    expect(get).toHaveBeenCalledTimes(FIRST_SIGN_IN_MAX_POLLS + 1)
    expect(get.mock.calls.at(-1)).toEqual(['/agents/bot'])
  })

  test('restart resets the count, so a restarted chain gets the whole bound again', async () => {
    const get = jest.fn(async () => answer(null))
    install(get)
    const { state, restart } = useFirstSignIn(botSlug())
    await advance(FIRST_SIGN_IN_POLL_MS * FIRST_SIGN_IN_MAX_POLLS)
    restart()

    await advance(FIRST_SIGN_IN_POLL_MS * FIRST_SIGN_IN_MAX_POLLS)

    // 120 from before plus 120 after the restart, then stopped again.
    expect([state.value, get.mock.calls.length]).toEqual(['stopped', FIRST_SIGN_IN_MAX_POLLS * 2])
  })
})

describe('stop() disposes the chain', () => {
  test('it clears the pending timer and leaves the state as it was', async () => {
    const get = jest.fn(async () => answer(null))
    install(get)
    const { state, stop } = useFirstSignIn(botSlug())
    await advance(FIRST_SIGN_IN_POLL_MS)
    expect(get).toHaveBeenCalledTimes(1)

    stop()

    expect(state.value).toBe('waiting')
    await advance(FIRST_SIGN_IN_POLL_MS * 5)
    expect(get).toHaveBeenCalledTimes(1)
  })

  test('a read in flight when the chain stops schedules no further poll', async () => {
    let resolveRead: (value: unknown) => void = () => undefined
    const get = jest.fn((): Promise<unknown> => new Promise((resolve) => { resolveRead = resolve }))
    install(get)
    const { state, stop } = useFirstSignIn(botSlug())

    await advance(FIRST_SIGN_IN_POLL_MS)
    expect(get).toHaveBeenCalledTimes(1)

    stop()
    resolveRead(answer(SIGNED_IN))
    await advance(0)

    // The obsolete answer neither carries the poll on nor rewrites the state the dialog owns.
    expect([state.value, get.mock.calls.length]).toEqual(['waiting', 1])
    await advance(FIRST_SIGN_IN_POLL_MS * 5)
    expect(get).toHaveBeenCalledTimes(1)
  })

  test('a read in flight from a previous slug cannot carry the new chain on', async () => {
    let resolveFirst: (value: unknown) => void = () => undefined
    const get = jest.fn((): Promise<unknown> => new Promise((resolve) => { resolveFirst = resolve }))
    install(get)
    const slug = ref<string | null>('bot')
    const { state } = useFirstSignIn(slug)

    await advance(FIRST_SIGN_IN_POLL_MS)
    expect(get.mock.calls).toEqual([['/agents/bot']])

    slug.value = 'other'
    resolveFirst(answer(SIGNED_IN))
    await advance(0)

    // The old account's answer must not mark the new one signed in.
    expect(state.value).toBe('waiting')
    await advance(FIRST_SIGN_IN_POLL_MS)
    expect(get.mock.calls).toEqual([['/agents/bot'], ['/agents/other']])
  })

  test('unmounting the component clears the timer', async () => {
    const get = jest.fn(async () => answer(null))
    install(get)
    const { unmount } = mountSetup(() => useFirstSignIn(botSlug()))
    await advance(FIRST_SIGN_IN_POLL_MS)
    expect(get).toHaveBeenCalledTimes(1)

    unmount()
    await advance(FIRST_SIGN_IN_POLL_MS * 5)

    expect(get).toHaveBeenCalledTimes(1)
  })
})
