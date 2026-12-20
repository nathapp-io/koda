import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import { join } from 'path'
import * as Vue from 'vue'
import type { FleetFlowDto, FleetFlowPage } from '../../lib/fleet-flows'

const composablePath = join(__dirname, '../..', 'composables', 'useThreadFlows.ts')
const flow = { id: 'f1', threadId: 't1', state: 'RUNNING' } as FleetFlowDto
const page = (records: FleetFlowDto[]): FleetFlowPage => ({ records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false })

/** Nuxt useState: one ref per key, shared by every caller in the same app. */
function installNuxtGlobals(get: jest.Mock): void {
  const store = new Map<string, unknown>()
  const g = globalThis as Record<string, unknown>
  g.useState = (key: string, init: () => unknown) => {
    if (!store.has(key)) store.set(key, Vue.ref(init()))
    return store.get(key)
  }
  g.useApi = () => ({ $api: { get } })
}

describe('useThreadFlows', () => {
  beforeEach(() => {
    const g = globalThis as Record<string, unknown>
    g.useState = undefined
    g.useApi = undefined
  })

  test('two consumers of one thread share a single flows request', async () => {
    let release: (value: FleetFlowPage) => void = () => undefined
    const get = jest.fn(() => new Promise<FleetFlowPage>(resolve => { release = resolve }))
    installNuxtGlobals(get)
    const { useThreadFlows } = await import(composablePath)
    const panel = useThreadFlows('web', 't1')
    const startFlow = useThreadFlows('web', 't1')

    const first = panel.load()
    const second = startFlow.load()
    release(page([flow]))
    await Promise.all([first, second])

    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith('/projects/web/flows?current=1&size=20&threadId=t1')
    expect(panel.records.value).toEqual([flow])
    expect(startFlow.records.value).toEqual([flow])
  })

  test('an older list response cannot overwrite a newly created flow shared with the panel', async () => {
    let release!: (value: FleetFlowPage) => void
    installNuxtGlobals(jest.fn(() => new Promise<FleetFlowPage>(resolve => { release = resolve })))
    const { useThreadFlows } = await import(composablePath)
    const panel = useThreadFlows('web', 't1')
    const pending = panel.load()
    useThreadFlows('web', 't1').recordCreated(flow)
    release(page([]))
    await pending
    expect(panel.records.value).toEqual([flow])
  })

  test('a later load after the first settles issues a fresh request for the thread', async () => {
    const get = jest.fn(async () => page([flow]))
    installNuxtGlobals(get)
    const { useThreadFlows } = await import(composablePath)
    const flows = useThreadFlows('web', 't1')
    await flows.load()
    await flows.load()
    expect(get).toHaveBeenCalledTimes(2)
  })

  test('a failed read leaves an empty list without throwing', async () => {
    const get = jest.fn(async () => { throw new Error('nope') })
    installNuxtGlobals(get)
    const { useThreadFlows } = await import(composablePath)
    const flows = useThreadFlows('web', 't1')
    await expect(flows.load()).resolves.toBeUndefined()
    expect(flows.records.value).toEqual([])
  })

  test('different threads keep separate lists and requests', async () => {
    const get = jest.fn(async () => page([]))
    installNuxtGlobals(get)
    const { useThreadFlows } = await import(composablePath)
    await Promise.all([useThreadFlows('web', 't1').load(), useThreadFlows('web', 't2').load()])
    expect(get).toHaveBeenCalledTimes(2)
  })

  test('B7: load collects every page of the thread flows', async () => {
    const second = { id: 'f2', threadId: 't1', state: 'RUNNING' } as FleetFlowDto
    const get = jest.fn(async (path: string): Promise<FleetFlowPage> => path.includes('current=2')
      ? { records: [second], total: 2, current: 2, size: 20, hasNext: false, hasPrev: true }
      : { records: [flow], total: 2, current: 1, size: 20, hasNext: true, hasPrev: false })
    installNuxtGlobals(get)
    const { useThreadFlows } = await import(composablePath)
    const flows = useThreadFlows('web', 't-page')

    await flows.load()

    expect(get.mock.calls.map(([path]) => path)).toEqual([
      '/projects/web/flows?current=1&size=20&threadId=t-page',
      '/projects/web/flows?current=2&size=20&threadId=t-page',
    ])
    expect(flows.records.value).toEqual([flow, second])
  })
})
