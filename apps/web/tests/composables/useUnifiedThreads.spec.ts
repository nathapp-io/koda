import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { useUnifiedThreads } from '~/composables/useUnifiedThreads'

const g = globalThis as Record<string, unknown>
const page = (id: string, hasNext = false) => ({ items: [{ id }], hasNext, threadsEnabled: true })

describe('useUnifiedThreads', () => {
  afterEach(() => { delete g.useApi })

  test('retains filters while paging and deduplicates overlapping rows', async () => {
    const get = jest.fn<() => Promise<ReturnType<typeof page>>>()
      .mockResolvedValueOnce(page('t1', true))
      .mockResolvedValueOnce({ ...page('t2'), items: [{ id: 't1' }, { id: 't2' }] })
    g.useApi = () => ({ $api: { get } })
    const history = useUnifiedThreads()
    await history.load('CLOSED', { scope: 'projects', q: ' work ' })
    await history.loadMore()
    await history.loadMore()
    expect(get).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenLastCalledWith('/threads/history', {
      query: { page: '2', size: '20', scope: 'projects', status: 'CLOSED', q: 'work' },
    })
    expect(history.threads.value.map(row => row.id)).toEqual(['t1', 't2'])
    expect(history.hasNext.value).toBe(false)
  })

  test('a new filter discards stale responses and stale errors', async () => {
    let finish!: (result: ReturnType<typeof page>) => void
    const get = jest.fn<() => Promise<ReturnType<typeof page>>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('stale'))
      .mockResolvedValueOnce(page('t1'))
    g.useApi = () => ({ $api: { get } })
    const history = useUnifiedThreads()
    const one = history.load()
    const two = history.load('CLOSED')
    await history.load('ARCHIVED', { scope: 'personal' })
    finish(page('stale', true))
    expect(await one).toBe(false)
    expect(await two).toBe(false)
    expect(history.status.value).toBe('ARCHIVED')
    expect(history.threads.value).toEqual([{ id: 't1' }])
    expect(history.hasNext.value).toBe(false)
  })
})
