import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import { join } from 'path'
import { ref } from 'vue'

const composablePath = join(__dirname, '../..', 'composables', 'useProjectSetupStatus.ts')
type Request = { query?: Record<string, string> }
type Api = { get: jest.Mock }
const keys = ['repos', 'agents', 'runner', 'model', 'knowledge'] as const

function withApi(api: Api) {
  const globals = globalThis as Record<string, unknown>
  globals.useApi = () => ({ $api: api })
}
function responseFor(path: string, request?: Request, overrides: Record<string, unknown> = {}) {
  if (path.endsWith('/fleet/repos')) return { records: [{ id: 'repo' }], ...overrides }
  if (path.endsWith('/members')) return { total: request?.query?.principals === 'all' ? 3 : 2, ...overrides }
  if (path.endsWith('/fleet/runners')) return { records: [{ enabled: true, online: true }], ...overrides }
  if (path.endsWith('/fleet/model-providers')) return { modelAvailable: true, ...overrides }
  return { enabled: true, repos: [{ status: 'indexed' }], ...overrides }
}
function successfulApi(overrides: Record<string, unknown> = {}): Api {
  return { get: jest.fn(async (path: string, request?: Request) => responseFor(path, request, overrides[path] as Record<string, unknown> ?? {})) }
}
function allAllowed() { return jest.fn(() => true) }

beforeEach(() => { (globalThis as Record<string, unknown>).useApi = undefined })

describe('useProjectSetupStatus', () => {
  test('AC-1: reads project model providers when credential read is allowed', async () => {
    const api = successfulApi()
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', key => key === 'project.credential.read')
    await status.load()
    expect(api.get.mock.calls.some(call => call[0] === '/projects/acme/fleet/model-providers')).toBe(true)
  })

  test.each([
    ['AC-2: true', { modelAvailable: true }, true],
    ['AC-3: false', { modelAvailable: false }, false],
    ['AC-4: omitted', {}, false],
  ])('%s reports model availability accurately', async (_name, answer, done) => {
    const api: Api = { get: jest.fn(async (path: string, request?: Request) => path.endsWith('/fleet/model-providers')
      ? answer
      : responseFor(path, request)) }
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', key => key === 'project.credential.read')
    await status.load()
    expect(status.items.value).toContainEqual({ key: 'model', done })
  })

  test('AC-5: rejected model provider read omits the model item', async () => {
    const api = successfulApi()
    api.get.mockImplementation(async (path: string, request?: Request) => {
      if (path.endsWith('/fleet/model-providers')) throw new Error('unavailable')
      return responseFor(path, request)
    })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', key => key === 'project.credential.read')
    await status.load()
    expect(api.get.mock.calls.some(call => call[0] === '/projects/acme/fleet/model-providers')).toBe(true)
    expect(status.items.value.some(item => item.key === 'model')).toBe(false)
  })

  test('AC-6: does not read model providers without credential read permission', async () => {
    const api = successfulApi()
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', () => false)
    await status.load()
    expect(api.get.mock.calls.some(call => call[0] === '/projects/acme/fleet/model-providers')).toBe(false)
  })

  test('AC-7: loads all five items in the required fixed order', async () => {
    withApi(successfulApi())
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.map((item: { key: string }) => item.key)).toEqual(keys)
  })

  test('AC-2: repos are done when the repo page has a record and uses size 100', async () => {
    const api = successfulApi()
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(api.get).toHaveBeenCalledWith('/projects/acme/fleet/repos', { query: { size: '100' } })
    expect(status.items.value.find((item: { key: string }) => item.key === 'repos').done).toBe(true)
  })

  test('AC-3: repos are not done for an empty page', async () => {
    const api = successfulApi({ '/projects/acme/fleet/repos': { records: [] } })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.find((item: { key: string }) => item.key === 'repos').done).toBe(false)
  })

  test('AC-4: agents are done when all-principal total exceeds user total', async () => {
    const api = successfulApi()
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(api.get).toHaveBeenCalledWith('/projects/acme/members', { query: { principals: 'all', size: '1' } })
    expect(api.get).toHaveBeenCalledWith('/projects/acme/members', { query: { size: '1' } })
    expect(status.items.value.find((item: { key: string }) => item.key === 'agents').done).toBe(true)
  })

  test('AC-5: agents are not done when the totals are equal', async () => {
    const api: Api = { get: jest.fn(async (path: string, request?: Request) => responseFor(path, request, path.endsWith('/members') ? { total: 2 } : {})) }
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.find((item: { key: string }) => item.key === 'agents').done).toBe(false)
  })

  test('AC-6: a runner that is enabled and online makes runner done', async () => {
    const api = successfulApi({ '/projects/acme/fleet/runners': { records: [{ enabled: true, online: true }] } })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(api.get).toHaveBeenCalledWith('/projects/acme/fleet/runners', { query: { size: '100' } })
    expect(status.items.value.find((item: { key: string }) => item.key === 'runner').done).toBe(true)
  })

  test('AC-6 (pages): an eligible runner on a later page still makes runner done', async () => {
    const api: Api = {
      get: jest.fn(async (path: string, request?: Request) => {
        if (!path.endsWith('/fleet/runners')) return responseFor(path, request)
        const current = request?.query?.current ?? '1'
        return current === '1'
          ? { records: [{ enabled: true, online: false }], hasNext: true }
          : { records: [{ enabled: false, online: false }, { enabled: true, online: true }], hasNext: true }
      }),
    }
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(api.get).toHaveBeenCalledWith('/projects/acme/fleet/runners', { query: { current: '2', size: '100' } })
    expect(status.items.value.find((item: { key: string }) => item.key === 'runner')?.done).toBe(true)
  })

  test('AC-6 (pages): the walk stops at the first page with no next page', async () => {
    const api = successfulApi({ '/projects/acme/fleet/runners': { records: [{ enabled: true, online: false }], hasNext: false } })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(api.get.mock.calls.filter(call => String(call[0]).endsWith('/fleet/runners'))).toHaveLength(1)
    expect(status.items.value.find((item: { key: string }) => item.key === 'runner')?.done).toBe(false)
  })

  test('AC-6 (pages): an unfinishable walk omits runner instead of reporting it not done', async () => {
    // Every page has a successor and no eligible runner: the walk hits its safety limit, so the
    // answer is unknown. Reporting it as "not done" would tell the viewer a runner is missing.
    const api: Api = {
      get: jest.fn(async (path: string, request?: Request) => path.endsWith('/fleet/runners')
        ? { records: [{ enabled: true, online: false }], hasNext: true }
        : responseFor(path, request)),
    }
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(api.get.mock.calls.filter(call => String(call[0]).endsWith('/fleet/runners'))).toHaveLength(20)
    expect(status.items.value.map((item: { key: string }) => item.key)).toEqual(['repos', 'agents', 'model', 'knowledge'])
  })

  test('AC-7: separate enabled and online runners do not make runner done', async () => {
    const api = successfulApi({ '/projects/acme/fleet/runners': { records: [{ enabled: true, online: false }, { enabled: false, online: true }] } })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.find((item: { key: string }) => item.key === 'runner').done).toBe(false)
  })

  test('AC-8: knowledge is done when every repo has left never status', async () => {
    const api = successfulApi({ '/projects/acme/knowledge/repos': { enabled: true, repos: [{ status: 'indexed' }, { status: 'queued' }] } })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.find((item: { key: string }) => item.key === 'knowledge').done).toBe(true)
  })

  test('AC-9: knowledge is not done when a repo has never status', async () => {
    const api = successfulApi({ '/projects/acme/knowledge/repos': { enabled: true, repos: [{ status: 'indexed' }, { status: 'never' }] } })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.find((item: { key: string }) => item.key === 'knowledge').done).toBe(false)
  })

  test('AC-10: omits knowledge when disabled', async () => {
    const api = successfulApi({ '/projects/acme/knowledge/repos': { enabled: false, repos: [{ status: 'never' }] } })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.map((item: { key: string }) => item.key)).not.toContain('knowledge')
  })

  test('AC-11: omits knowledge when there are no repos', async () => {
    const api = successfulApi({ '/projects/acme/knowledge/repos': { enabled: true, repos: [] } })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.map((item: { key: string }) => item.key)).not.toContain('knowledge')
  })

  test('AC-12: does not read members without member.read', async () => {
    const api = successfulApi()
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const can = jest.fn((key: string) => key !== 'member.read')
    const status = useProjectSetupStatus(() => 'acme', can)
    await status.load()
    expect(api.get.mock.calls.some((call) => call[0] === '/projects/acme/members')).toBe(false)
  })

  test('AC-13: omits runners when the runners read rejects', async () => {
    const api = successfulApi()
    api.get.mockImplementation(async (path: string, request?: Request) => {
      if (path.endsWith('/fleet/runners')) throw new Error('unavailable')
      return responseFor(path, request)
    })
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', allAllowed())
    await status.load()
    expect(status.items.value.map((item: { key: string }) => item.key)).toEqual(['repos', 'agents', 'model', 'knowledge'])
  })

  test('AC-14: only the latest overlapping load commits items and clears pending', async () => {
    const resolvers: Array<(value: unknown) => void> = []
    const api: Api = {
      get: jest.fn(() => new Promise((resolve) => { resolvers.push(resolve) })),
    }
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => 'acme', (key) => key === 'fleet.repo.read')
    const first = status.load()
    const second = status.load()

    expect(api.get).toHaveBeenCalledTimes(2)
    resolvers[0]({ records: [{ id: 'stale' }] })
    await first
    expect(status.pending.value).toBe(true)
    expect(status.items.value).toEqual([])

    resolvers[1]({ records: [] })
    await second
    expect(status.pending.value).toBe(false)
    expect(status.items.value).toEqual([{ key: 'repos', done: false }])
  })

  test('AC-14: ignores read results after slug changes during load', async () => {
    const slug = ref('old')
    let resolveRepos!: (value: unknown) => void
    const api: Api = { get: jest.fn((path: string) => path.endsWith('/fleet/repos') ? new Promise((resolve) => { resolveRepos = resolve }) : Promise.resolve(responseFor(path))) }
    withApi(api)
    const { useProjectSetupStatus } = await import(composablePath)
    const status = useProjectSetupStatus(() => slug.value, allAllowed())
    const loading = status.load()
    await Promise.resolve()
    slug.value = 'new'
    slug.value = 'old'
    resolveRepos({ records: [{ id: 'old' }] })
    await loading
    expect(status.items.value).toEqual([])
  })
})
