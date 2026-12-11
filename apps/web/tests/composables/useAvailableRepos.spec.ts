import { afterEach, expect, jest, test } from '@jest/globals'
import { useAvailableRepos } from '~/composables/useAvailableRepos'
import type { FleetAvailableRepos } from '~/lib/fleet-types'

/**
 * US-003: `useAvailableRepos` — one read of `GET /fleet/repos/available`, its three states, and the
 * two answers that must be thrown away (a superseded request, and a body that is not a listing).
 *
 * The composable reads `useApi` as a Nuxt auto-import, so the spec installs it on globalThis the way
 * `tests/composables/useAgentRecheck.spec.ts` does.
 */
const g = globalThis as Record<string, unknown>

const listing = (over: Partial<FleetAvailableRepos> = {}): FleetAvailableRepos => ({
  provider: 'github',
  installUrl: 'https://github.com/apps/koda-nax/installations/new',
  truncated: false,
  fetchedAt: '2026-11-01T00:00:00Z',
  accounts: [],
  ...over,
})

function install(get: jest.Mock): void {
  g.useApi = () => ({ $api: { get } })
}

afterEach(() => {
  delete g.useApi
})

test('load asks for the github listing and keeps the answer', async () => {
  const answer = listing({ truncated: true })
  const get = jest.fn(async () => answer)
  install(get)

  const { load, listing: state, error, pending } = useAvailableRepos()
  await load()

  expect(get.mock.calls).toEqual([['/fleet/repos/available', { query: { provider: 'github' } }]])
  expect(state.value).toEqual(answer)
  expect(error.value).toBeNull()
  expect(pending.value).toBe(false)
})

test('load with refresh asks the API to skip its cache', async () => {
  const get = jest.fn(async () => listing())
  install(get)

  const { load } = useAvailableRepos()
  await load({ refresh: true })

  expect(get.mock.calls[0]).toEqual(['/fleet/repos/available', { query: { provider: 'github', refresh: 'true' } }])
})

test('pending is true while the request runs', async () => {
  let answer: (value: FleetAvailableRepos) => void = () => undefined
  install(jest.fn(() => new Promise<FleetAvailableRepos>((resolve) => { answer = resolve })))

  const { load, pending } = useAvailableRepos()
  const done = load()
  expect(pending.value).toBe(true)

  answer(listing())
  await done
  expect(pending.value).toBe(false)
})

test('a rejected request records the message and clears the listing', async () => {
  const get = jest.fn()
    .mockResolvedValueOnce(listing())
    .mockRejectedValueOnce(new Error('forge down'))
  install(get)

  const { load, listing: state, error, pending } = useAvailableRepos()
  await load()
  await load({ refresh: true })

  expect(state.value).toBeNull()
  expect(error.value).toBe('forge down')
  expect(pending.value).toBe(false)
})

test('a body without an accounts array is treated as an unavailable listing', async () => {
  install(jest.fn(async () => ({ provider: 'github' })))

  const { load, listing: state, error } = useAvailableRepos()
  await load()

  expect(state.value).toBeNull()
  expect(error.value).not.toBeNull()
})

test('an undefined answer is an unavailable listing', async () => {
  install(jest.fn())

  const { load, listing: state, error } = useAvailableRepos()
  await load()

  expect(state.value).toBeNull()
  expect(error.value).not.toBeNull()
})

test('an answer that a newer request superseded is ignored', async () => {
  const resolvers: ((value: FleetAvailableRepos) => void)[] = []
  install(jest.fn(() => new Promise<FleetAvailableRepos>((resolve) => { resolvers.push(resolve) })))

  const { load, listing: state, pending } = useAvailableRepos()
  const first = load()
  const second = load({ refresh: true })

  // The newer answer lands first, then the stale one: the stale one must not overwrite it.
  resolvers[1]?.(listing({ fetchedAt: '2026-11-01T00:05:00Z' }))
  await second
  expect(state.value?.fetchedAt).toBe('2026-11-01T00:05:00Z')
  expect(pending.value).toBe(false)

  resolvers[0]?.(listing({ fetchedAt: '2026-11-01T00:00:00Z' }))
  await first
  expect(state.value?.fetchedAt).toBe('2026-11-01T00:05:00Z')
  expect(pending.value).toBe(false)
})

test('a stale rejection does not replace the newer answer with an error', async () => {
  const resolvers: { resolve: (value: FleetAvailableRepos) => void; reject: (reason: Error) => void }[] = []
  install(jest.fn(() => new Promise<FleetAvailableRepos>((resolve, reject) => { resolvers.push({ resolve, reject }) })))

  const { load, listing: state, error } = useAvailableRepos()
  const first = load()
  const second = load({ refresh: true })

  resolvers[1]?.resolve(listing({ fetchedAt: '2026-11-01T00:05:00Z' }))
  await second
  resolvers[0]?.reject(new Error('stale failure'))
  await first

  expect(state.value?.fetchedAt).toBe('2026-11-01T00:05:00Z')
  expect(error.value).toBeNull()
})
