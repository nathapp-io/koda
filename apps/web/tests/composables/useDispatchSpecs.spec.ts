import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { join } from 'path'

const composablePath = join(__dirname, '../..', 'composables', 'useDispatchSpecs.ts')
const g = globalThis as Record<string, unknown>
const entry = (path: string, feature: string | null) => ({ path, feature })
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const list = (paths: string[]) => ({ ref: 'main', files: paths.map(path => entry(path, null)), truncated: false })

describe('useDispatchSpecs', () => {
  beforeEach(() => { g.useApi = undefined })

  test('AC-1: requests the repository specs with a trimmed non-empty ref', async () => {
    const get = jest.fn(async () => list([]))
    g.useApi = () => ({ $api: { get } })
    const { useDispatchSpecs } = await import(composablePath)
    await useDispatchSpecs('web').load('repo-1', 'feat/x')
    expect(get).toHaveBeenCalledWith('/projects/web/fleet/repos/repo-1/specs', { query: { ref: 'feat/x' } })
  })

  test('AC-2: omits the query for a whitespace-only ref', async () => {
    const get = jest.fn(async () => list([]))
    g.useApi = () => ({ $api: { get } })
    const { useDispatchSpecs } = await import(composablePath)
    await useDispatchSpecs('web').load('repo-1', '  ')
    expect(get).toHaveBeenCalledWith('/projects/web/fleet/repos/repo-1/specs')
  })

  test('AC-3: sets loading synchronously during a subsequent pending load', async () => {
    const pending = deferred<ReturnType<typeof list>>()
    const get = jest.fn().mockResolvedValueOnce(list(['first.md'])).mockReturnValueOnce(pending.promise)
    g.useApi = () => ({ $api: { get } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    await specs.load('repo-1', 'main')
    const loading = specs.load('repo-1', 'next')
    expect(specs.status.value).toBe('loading')
    pending.resolve(list([]))
    await loading
  })

  test('AC-4: clears files synchronously during a subsequent pending load', async () => {
    const pending = deferred<ReturnType<typeof list>>()
    const get = jest.fn().mockResolvedValueOnce(list(['first.md'])).mockReturnValueOnce(pending.promise)
    g.useApi = () => ({ $api: { get } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    await specs.load('repo-1', 'main')
    const loading = specs.load('repo-1', 'next')
    expect(specs.files.value).toEqual([])
    pending.resolve(list([]))
    await loading
  })

  test('AC-5: stores the files from a successful load', async () => {
    const files = [entry('.nax/features/a/spec.md', 'a'), entry('.nax/specs/b.md', null)]
    g.useApi = () => ({ $api: { get: jest.fn(async () => ({ ref: 'main', files, truncated: false })) } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    await specs.load('repo-1', 'main')
    expect(specs.files.value).toEqual(files)
  })

  test('AC-6: marks a successful load ready', async () => {
    g.useApi = () => ({ $api: { get: jest.fn(async () => list([])) } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    await specs.load('repo-1', 'main')
    expect(specs.status.value).toBe('ready')
  })

  test('AC-7: stores the truncated flag', async () => {
    g.useApi = () => ({ $api: { get: jest.fn(async () => ({ ...list([]), truncated: true })) } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    await specs.load('repo-1', 'main')
    expect(specs.truncated.value).toBe(true)
  })

  test('AC-8: marks a rejected load failed', async () => {
    g.useApi = () => ({ $api: { get: jest.fn(async () => { throw new Error('offline') }) } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    await specs.load('repo-1', 'main')
    expect(specs.status.value).toBe('failed')
  })

  test('AC-9: leaves files empty after a rejected load', async () => {
    g.useApi = () => ({ $api: { get: jest.fn(async () => { throw new Error('offline') }) } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    await specs.load('repo-1', 'main')
    expect(specs.files.value).toEqual([])
  })

  test('AC-10: ignores an older request that answers after the newest request', async () => {
    const first = deferred<ReturnType<typeof list>>()
    const second = deferred<ReturnType<typeof list>>()
    const get = jest.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    g.useApi = () => ({ $api: { get } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    const oldLoad = specs.load('repo-1', 'old')
    const newLoad = specs.load('repo-1', 'new')
    second.resolve(list(['new.md']))
    await newLoad
    first.resolve(list(['old.md']))
    await oldLoad
    expect(specs.files.value).toEqual([entry('new.md', null)])
  })

  test('AC-11: reset during a pending load keeps status idle when it answers', async () => {
    const pending = deferred<ReturnType<typeof list>>()
    const get = jest.fn().mockReturnValue(pending.promise)
    g.useApi = () => ({ $api: { get } })
    const { useDispatchSpecs } = await import(composablePath)
    const specs = useDispatchSpecs('web')
    const loading = specs.load('repo-1', 'main')
    specs.reset()
    pending.resolve(list(['late.md']))
    await loading
    expect(specs.status.value).toBe('idle')
  })
})
