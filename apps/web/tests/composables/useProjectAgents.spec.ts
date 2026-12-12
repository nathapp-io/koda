import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import { join } from 'path'

const composablePath = join(__dirname, '../..', 'composables', 'useProjectAgents.ts')
/** Permissions P1 US-011: the roster carries no `roles` (bindings are the role truth) and no `scoping`. */
interface Agent { slug: string; name: string; status: string; capabilities: string[]; openTicketCount: number; openTicketRefs: string[]; addedAt: string; addedBy: { id: string; name: string | null } | null }
const agent = (slug: string, over: Partial<Agent> = {}): Agent => ({ slug, name: slug, status: 'ACTIVE', capabilities: ['code.write'], openTicketCount: 0, openTicketRefs: [], addedAt: '2026-01-01T00:00:00.000Z', addedBy: null, ...over })
const list = (over: { items?: unknown } = {}) => ({ items: over.items ?? [] })
function withApi(api: Record<string, jest.Mock>): void { (globalThis as Record<string, unknown>).useApi = () => ({ $api: api }) }

describe('useProjectAgents', () => {
  beforeEach(() => { (globalThis as Record<string, unknown>).useApi = undefined })
  test('AC-1: load sets items to the one agent a { items } response carries', async () => {
    const get = jest.fn(async () => list({ items: [agent('builder')] })); withApi({ get })
    const { useProjectAgents } = await import(composablePath); const roster = useProjectAgents('p')
    await roster.load()
    expect(get).toHaveBeenCalledWith('/projects/p/agents')
    expect(roster.items.value.map(a => a.slug)).toEqual(['builder'])
    expect(roster.error.value).toBeNull()
  })
  test('AC-2: the return value has no scoping property', async () => {
    withApi({ get: jest.fn(async () => list({ items: [agent('builder')] })) })
    const { useProjectAgents } = await import(composablePath)
    const roster = useProjectAgents('p')
    await roster.load()
    expect(roster).not.toHaveProperty('scoping')
  })
  test('load maps malformed items to an empty roster', async () => {
    withApi({ get: jest.fn(async () => list({ items: 'not-an-array' })) })
    const { useProjectAgents } = await import(composablePath)
    const roster = useProjectAgents('acme')
    await roster.load()
    expect(roster.items.value).toEqual([])
  })
  test('load toggles pending while request is outstanding', async () => {
    let resolveGet: (value: unknown) => void = () => undefined
    const get = jest.fn(() => new Promise(resolve => { resolveGet = resolve }))
    withApi({ get })
    const { useProjectAgents } = await import(composablePath)
    const roster = useProjectAgents('acme')
    const pendingRequest = roster.load()
    expect(roster.pending.value).toBe(true)
    resolveGet(list({ items: [agent('builder')] }))
    await pendingRequest
    expect(roster.pending.value).toBe(false)
  })
  test('an empty response gives an empty roster', async () => {
    withApi({ get: jest.fn(async () => ({})) }); const { useProjectAgents } = await import(composablePath); const roster = useProjectAgents('acme')
    await roster.load(); expect(roster.items.value).toEqual([]); expect(roster).not.toHaveProperty('scoping')
  })
  test('load records rejection and clears pending', async () => {
    withApi({ get: jest.fn(async () => { throw new Error('roster down') }) }); const { useProjectAgents } = await import(composablePath); const roster = useProjectAgents('acme')
    await roster.load(); expect((roster.error.value as Error).message).toBe('roster down'); expect(roster.pending.value).toBe(false)
  })
  test('AC-2: refresh requests GET /projects/web/agents', async () => {
    const get = jest.fn(async () => list({ items: [agent('a')] }))
    withApi({ get }); const { useProjectAgents } = await import(composablePath); const roster = useProjectAgents('web')
    await roster.refresh()
    expect(get).toHaveBeenCalledWith('/projects/web/agents')
  })
  test('refresh re-runs load mapping', async () => {
    const get = jest.fn().mockImplementationOnce(async () => list({ items: [agent('a')] })).mockImplementationOnce(async () => list({ items: [agent('a'), agent('b')] }))
    withApi({ get }); const { useProjectAgents } = await import(composablePath); const roster = useProjectAgents('acme')
    await roster.load(); await roster.refresh(); expect(get).toHaveBeenCalledTimes(2); expect(roster.items.value.map(a => a.slug)).toEqual(['a', 'b'])
  })
  test('AC-3: a rejected refresh GET retains the previously loaded rows', async () => {
    const failure = new Error('refresh failed'); const get = jest.fn().mockImplementationOnce(async () => list({ items: [agent('kept')] })).mockImplementationOnce(async () => { throw failure })
    withApi({ get }); const { useProjectAgents } = await import(composablePath); const roster = useProjectAgents('web')
    await roster.load(); await roster.refresh()
    expect(roster.items.value.map(a => a.slug)).toEqual(['kept'])
  })
  test('AC-4: a rejected refresh GET stores the same error object', async () => {
    const failure = new Error('failure'); const get = jest.fn().mockImplementationOnce(async () => list({ items: [agent('kept')] })).mockImplementationOnce(async () => { throw failure })
    withApi({ get }); const { useProjectAgents } = await import(composablePath); const roster = useProjectAgents('web')
    await roster.load(); await roster.refresh()
    expect(roster.error.value).toBe(failure)
  })
  test('has no roster mutation methods', async () => {
    withApi({ get: jest.fn(async () => list()) }); const { useProjectAgents } = await import(composablePath); const roster = useProjectAgents('web')
    expect(roster).not.toHaveProperty('add'); expect(roster).not.toHaveProperty('remove'); expect(roster).not.toHaveProperty('changeStatus')
  })
})
