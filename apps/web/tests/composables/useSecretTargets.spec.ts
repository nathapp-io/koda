/** The CI target calls of one scope, and the reload while a copy is still being made or removed. */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { effectScope, ref } from 'vue'
import { loadSourceModule, webFile } from '../helpers/mount-sfc'

type Module = typeof import('../../composables/useSecretTargets')
type Polling = typeof import('../../composables/useTargetPolling')

const get = jest.fn<(path: string) => Promise<unknown>>()
const post = jest.fn<(path: string, body?: Record<string, unknown>) => Promise<unknown>>()
const remove = jest.fn<(path: string, options: unknown) => Promise<unknown>>()

const load = (): Module => loadSourceModule(webFile('composables', 'useSecretTargets.ts'), {
  useApi: () => ({ $api: { get, post, delete: remove } }),
}) as unknown as Module

beforeEach(() => {
  get.mockReset().mockResolvedValue([])
  post.mockReset().mockResolvedValue({})
  remove.mockReset().mockResolvedValue(undefined)
})

describe('useSecretTargets', () => {
  test.each([
    [{ kind: 'global' } as const, '/fleet/secrets/s%2F1'],
    [{ kind: 'project', slug: 'web' } as const, '/projects/web/secrets/s%2F1'],
  ])('%o calls the routes of its scope', async (scope, base) => {
    const api = load().useSecretTargets(scope)
    await api.load('s/1')
    expect(get).toHaveBeenCalledWith(`${base}/targets`)
    await api.add('s/1', { repoId: 'r1', kind: 'GITHUB_REPO' }, { password: 'pw' })
    expect(post).toHaveBeenCalledWith(`${base}/targets`, { password: 'pw', repoId: 'r1', kind: 'GITHUB_REPO' })
    await api.remove('s/1', 't/1', true, { password: 'pw' })
    expect(remove).toHaveBeenCalledWith(`${base}/targets/t%2F1`, { body: { password: 'pw', keepForgeCopy: true } })
    await api.sync('s/1')
    expect(post).toHaveBeenLastCalledWith(`${base}/sync`)
  })

  test('reads never run side by side', async () => {
    const answers: Array<(rows: unknown[]) => void> = []
    get.mockImplementation(() => new Promise((resolve) => { answers.push(resolve) }))
    const api = load().useSecretTargets({ kind: 'global' })
    const first = api.load('s1')
    const second = api.load('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(get).toHaveBeenCalledTimes(1)
    answers[0]?.([{ id: 'old' }])
    await first
    await Promise.resolve()
    expect(get).toHaveBeenCalledTimes(2)
    answers[1]?.([{ id: 'new' }])
    await second
    expect(api.targets.value).toEqual([{ id: 'new' }])
  })

  test('a failed read rethrows and the next one still runs', async () => {
    get.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([{ id: 't1' }])
    const api = load().useSecretTargets({ kind: 'global' })
    await expect(api.load('s1')).rejects.toThrow('down')
    await api.load('s1')
    expect(api.targets.value).toEqual([{ id: 't1' }])
  })
})

describe('useTargetPolling', () => {
  const { useTargetPolling } = loadSourceModule(webFile('composables', 'useTargetPolling.ts')) as unknown as Polling

  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  const setup = (waiting = true) => {
    const state = ref(waiting)
    const read = jest.fn<() => Promise<void>>().mockResolvedValue(undefined)
    return { state, read, polling: useTargetPolling(() => state.value, read) }
  }

  test('reads every 5 seconds while something waits, and stops when nothing does', async () => {
    const { state, read, polling } = setup()
    polling.restart()
    await jest.advanceTimersByTimeAsync(4_999)
    expect(read).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(5_000)
    expect(read).toHaveBeenCalledTimes(2)
    state.value = false
    await jest.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledTimes(3)
  })

  test('does not start when nothing waits', async () => {
    const { read, polling } = setup(false)
    polling.restart()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(read).not.toHaveBeenCalled()
  })

  test('gives up after 2 minutes', async () => {
    const { read, polling } = setup()
    polling.restart()
    await jest.advanceTimersByTimeAsync(600_000)
    expect(read).toHaveBeenCalledTimes(24)
  })

  test('a slow read is not overtaken by the next', async () => {
    const { read, polling } = setup()
    read.mockImplementation(() => new Promise<void>(() => undefined))
    polling.restart()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledTimes(1)
  })

  test('a failed read is tried again', async () => {
    const { read, polling } = setup()
    read.mockRejectedValue(new Error('down'))
    polling.restart()
    await jest.advanceTimersByTimeAsync(10_000)
    expect(read).toHaveBeenCalledTimes(2)
  })

  test('says when it gives up with something still waiting', async () => {
    const gaveUp = jest.fn()
    const polling = useTargetPolling(() => true, async () => undefined, gaveUp)
    polling.restart()
    await jest.advanceTimersByTimeAsync(115_000)
    expect(gaveUp).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(5_000)
    expect(gaveUp).toHaveBeenCalledTimes(1)
  })

  test('a restart after its owner is gone starts nothing', async () => {
    const scope = effectScope()
    const read = jest.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const polling = scope.run(() => useTargetPolling(() => true, read))
    scope.stop()
    polling?.restart()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(read).not.toHaveBeenCalled()
  })

  test('stop ends it, and a restart during a read does not start a second loop', async () => {
    const { read, polling } = setup()
    let answer: () => void = () => undefined
    read.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve }))
    polling.restart()
    await jest.advanceTimersByTimeAsync(5_000)
    polling.restart()
    answer()
    await jest.advanceTimersByTimeAsync(5_000)
    expect(read).toHaveBeenCalledTimes(2)
    polling.stop()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledTimes(2)
  })
})
