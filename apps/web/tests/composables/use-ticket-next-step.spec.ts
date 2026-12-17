import { afterEach, describe, expect, jest, test } from '@jest/globals'

const g = globalThis as Record<string, unknown>
const runsPath = '/projects/web/tickets/WEB-3/fleet-jobs'
const threadsPath = '/projects/web/threads'

function job(resultPrUrl: string | null = null) {
  return {
    id: 'run1', repoId: 'repo1', feature: 'f', command: 'RUN', state: 'COMPLETED',
    queuedAt: '2026-01-02T00:00:00.000Z', resultPrUrl, threadId: null,
    resultBranch: null,
  }
}

async function composable(get: jest.Mock) {
  g.useApi = () => ({ $api: { get } })
  return (await import('~/composables/useTicketNextStep')).useTicketNextStep('web', 'WEB-3')
}

describe('useTicketNextStep', () => {
  afterEach(() => { delete g.useApi; delete g.useAppToast })

  test.each([true, false])('resolves an older plan origin with threads enabled=%s', async enabled => {
    const get = jest.fn(async (path: string) => {
      if (path === runsPath) return [{ ...job(), command: 'PLAN', threadId: 'old' }]
      if (path === threadsPath) return { items: [], threadsEnabled: enabled }
      return { id: 'old', status: 'ACTIVE', ticket: { ref: 'WEB-3' } }
    })
    const next = await composable(get)
    await next.load([], { runs: true, threads: true })
    expect(get).toHaveBeenCalledWith(threadsPath + '/old')
    expect(next.step.value).toMatchObject({ kind: enabled ? 'implement' : 'openThread', threadId: 'old' })
    expect(next.threads.value).toEqual([])
  })

  test('published discussions stay read only when threads are disabled', async () => {
    const next = await composable(jest.fn(async () => ({ items: [{ id: 'x', status: 'ACTIVE', worktrees: [{ specPublished: true }] }], threadsEnabled: false })))
    await next.load([], { runs: false, threads: true })
    expect(next.step.value).toEqual({ kind: 'openThread', threadId: 'x' })
  })

  test('AC-1 reads fleet jobs when run permission is granted', async () => {
    const get = jest.fn(async () => [])
    const next = await composable(get)
    await next.load([], { runs: true, threads: false })
    expect(get).toHaveBeenCalledWith(runsPath)
  })

  test('AC-2 reads ticket threads with the requested query when thread permission is granted', async () => {
    const get = jest.fn(async () => ({ items: [] }))
    const next = await composable(get)
    await next.load([], { runs: false, threads: true })
    expect(get).toHaveBeenCalledWith(threadsPath, { query: { ticket: 'WEB-3', size: '20' } })
  })

  test('AC-3 makes no reads when both gates are closed and selects writeSpec', async () => {
    const get = jest.fn()
    const next = await composable(get)
    await next.load([], { runs: false, threads: false })
    expect(get).not.toHaveBeenCalled()
    expect(next.step.value).toEqual({ kind: 'writeSpec' })
  })

  test('AC-4 ignores archived threads and selects the first non-archived thread', async () => {
    const get = jest.fn(async () => ({ items: [{ id: 'old', status: 'ARCHIVED' }, { id: 'th2', status: 'ACTIVE' }] }))
    const next = await composable(get)
    await next.load([], { runs: false, threads: true })
    expect(next.step.value).toEqual({ kind: 'openThread', threadId: 'th2' })
  })

  test('AC-5 rejected reads leave step null without a toast', async () => {
    const errorToast = jest.fn()
    g.useAppToast = () => ({ error: errorToast })
    const get = jest.fn(async () => { throw new Error('offline') })
    const next = await composable(get)
    await next.load([], { runs: true, threads: false })
    expect(next.step.value).toBeNull()
    expect(errorToast).not.toHaveBeenCalled()
  })

  test('malformed thread-list answers leave step null', async () => {
    const get = jest.fn(async () => ({ items: {} }))
    const next = await composable(get)
    await next.load([], { runs: false, threads: true })
    expect(next.step.value).toBeNull()
  })

  test('AC-6 malformed fleet-job answers leave step null', async () => {
    const get = jest.fn(async () => ({}))
    const next = await composable(get)
    await next.load([], { runs: true, threads: false })
    expect(next.step.value).toBeNull()
  })

  test('AC-7 latest load wins when an earlier open-PR read settles last', async () => {
    let settleFirst!: (value: unknown) => void
    const first = new Promise<unknown>((resolve) => { settleFirst = resolve })
    const get = jest.fn()
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce([])
    const next = await composable(get)
    const earlier = next.load([{ url: 'https://example.test/pr/42', prNumber: 42, prState: 'open' }], { runs: true, threads: false })
    const later = next.load([], { runs: true, threads: false })
    await later
    settleFirst([job('https://example.test/pr/42')])
    await earlier
    expect(next.step.value).toEqual({ kind: 'writeSpec' })
  })

  test('a partial failure retains authorized history, clears the action and recovers on retry', async () => {
    const get = jest.fn().mockResolvedValueOnce([job('https://example.test/pr/42')])
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ items: [{ id: 'thread', status: 'ACTIVE' }] })
    const next = await composable(get)
    await next.load([], { runs: true, threads: false })
    await next.load([], { runs: true, threads: true })
    expect(next.failed.value).toBe(true)
    expect(next.step.value).toBeNull()
    expect(next.runs.value).toHaveLength(1)
    expect(next.threads.value).toHaveLength(1)
    await next.load([], { runs: false, threads: false })
    expect(next.failed.value).toBe(false)
    expect(next.runs.value).toEqual([])
    expect(next.threads.value).toEqual([])
  })

  test('disabled threads do not suggest spec creation', async () => {
    const next = await composable(jest.fn().mockResolvedValue({ items: [], threadsEnabled: false }))
    await next.load([], { runs: false, threads: true })
    expect(next.step.value).toBeNull()
  })

  test('server revocation clears previously visible jobs and discussions', async () => {
    const get = jest.fn().mockResolvedValueOnce([job('https://example.test/pr/42')])
      .mockResolvedValueOnce({ items: [{ id: 'thread', status: 'ACTIVE' }] })
      .mockRejectedValue({ status: 403 })
    const next = await composable(get)
    await next.load([], { runs: true, threads: true })
    expect(next.runs.value).toHaveLength(1)
    expect(next.threads.value).toHaveLength(1)
    await next.load([], { runs: true, threads: true })
    expect(next.runs.value).toEqual([])
    expect(next.threads.value).toEqual([])
    expect(next.step.value).toBeNull()
  })
})
