import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import type { Ref } from 'vue'
import { useThreadFlowStatus, useThreadFlowStatusDriver } from '~/composables/useThreadFlowStatus'
import { useThreadFlows } from '~/composables/useThreadFlows'
import type { FleetFlowDto, FleetFlowJobDto } from '~/lib/fleet-flows'
import { threadFlowStatus } from '~/lib/thread-flow-status'
import type { ChatMessageDto } from '~/lib/thread-types'
import { mountSetup } from '../helpers/mount-sfc'

/**
 * US-003: shared flow status (`useThreadFlowStatus`) and its lifecycle/timer refresh driver
 * (`useThreadFlowStatusDriver`).
 *
 * Both composables read Nuxt auto-imports (`useState`, `useProjectPermissions`) and the shared
 * `useThreadFlows` -> `useFleetFlows` -> `useApi` chain. The harness installs those globals the way
 * the other composable specs in this folder do.
 */

const g = globalThis as Record<string, unknown>

const flow = (overrides: Partial<FleetFlowDto> = {}): FleetFlowDto => ({
  id: 'f1',
  projectId: 'p1',
  repoId: 'r1',
  threadId: 't1',
  entry: 'THREAD',
  createdBy: { type: 'USER', id: 'u1' },
  branch: 'main',
  specSha: 'sha',
  pinnedRunnerId: null,
  roles: { reviewer: 'r', supervisor: 's' },
  costCapUsd: '10',
  spentUsd: '0.04',
  state: 'RUNNING',
  approval: null, uiMockGap: null, uiMockGapAcked: false,
  stopReason: null,
  stopDetail: null,
  endedAt: null,
  createdAt: '2026-12-20T10:00:00Z',
  features: [{
    feature: 'feat-a',
    specPath: '.nax/features/feat-a/spec.md',
    branch: null,
    dependsOn: [],
    state: 'RUNNING',
    currentStep: 'PLAN',
    prNumber: null,
    questionsJobId: null,
    questions: null,
    answers: null,
    answeredAt: null, mockPaths: [], mockRefsMissing: [],
  }],
  url: '',
  ...overrides,
})

const page = (records: readonly FleetFlowDto[]) => ({
  records: [...records],
  total: records.length,
  current: 1,
  size: 20,
  hasNext: false,
  hasPrev: false,
})

const overview = (jobs: readonly FleetFlowJobDto[] = []) => ({
  repo: null,
  ticketRef: null,
  jobs: [...jobs],
  truncated: false,
  unknownCostCount: 0,
})

interface Harness {
  canRead: Ref<boolean>
  get: jest.Mock
  toast: { success: jest.Mock; error: jest.Mock }
  useAppToast: jest.Mock
}

function install(options: { held?: boolean; get?: jest.Mock } = {}): Harness {
  const store = new Map<string, unknown>()
  const canRead = Vue.ref(options.held ?? true)
  const get = options.get ?? jest.fn(async (path: string) =>
    path.endsWith('/overview') ? overview() : page([flow()]))
  const toast = { success: jest.fn(), error: jest.fn() }
  const useAppToast = jest.fn(() => toast)
  g.useState = (key: string, init: () => unknown) => {
    if (!store.has(key)) store.set(key, Vue.ref(init()))
    return store.get(key)
  }
  g.useApi = () => ({ $api: { get } })
  g.useProjectPermissions = () => ({
    permissions: Vue.computed(() => ({
      has: (key: string) => key === 'fleet.flow.read' && canRead.value,
      hasOwn: (key: string) => key === 'fleet.flow.read' && canRead.value,
    })),
  })
  g.useAppToast = useAppToast
  return { canRead, get, toast, useAppToast }
}

const listCalls = (get: jest.Mock): number =>
  get.mock.calls.filter(([path]) => String(path).includes('/flows?')).length

const settle = async (): Promise<void> => {
  await jest.advanceTimersByTimeAsync(0)
  for (let i = 0; i < 6; i++) await Promise.resolve()
  await Vue.nextTick()
}

function mountDriver(
  slug: string,
  threadId: string,
  messages: Ref<ChatMessageDto[]>,
): { driver: { notifyFleetJob: () => void; notifyResync: () => void }; unmount: () => void } {
  let driver: { notifyFleetJob: () => void; notifyResync: () => void } | undefined
  const mounted = mountSetup(() => {
    driver = useThreadFlowStatusDriver(slug, threadId, messages)
  })
  if (!driver) throw new Error('driver was not created')
  return { driver, unmount: mounted.unmount }
}

afterEach(() => {
  jest.useRealTimers()
  delete g.useState
  delete g.useApi
  delete g.useProjectPermissions
  delete g.useAppToast
})

describe('useThreadFlowStatus', () => {
  test('AC-1: two consumers of one thread join one flow list read', async () => {
    const threadId = 't-ac1'
    let releaseList!: (value: unknown) => void
    const get = jest.fn((path: string): Promise<unknown> => path.endsWith('/overview')
      ? Promise.resolve(overview())
      : new Promise((resolve) => { releaseList = resolve }))
    const h = install({ get })
    const first = useThreadFlowStatus('acme', threadId)
    const second = useThreadFlowStatus('acme', threadId)

    const one = first.refresh()
    const two = second.refresh()
    expect(listCalls(h.get)).toBe(1)

    releaseList(page([flow()]))
    await Promise.all([one, two])

    expect(listCalls(h.get)).toBe(1)
    expect(h.get).toHaveBeenCalledWith(`/projects/acme/flows?current=1&size=20&threadId=${threadId}`)
    expect(first.status.value?.flowId).toBe('f1')
    expect(second.status.value?.flowId).toBe('f1')
  })

  test('AC-2: status.flowId is the id threadFlowStatus selects from the loaded flows', async () => {
    const threadId = 't-ac2'
    const running = flow({ id: 'f1', state: 'RUNNING', createdAt: '2026-12-20T10:00:00Z' })
    const done = flow({ id: 'f2', state: 'COMPLETED', createdAt: '2026-12-20T11:00:00Z' })
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([running, done]))
    install({ get })
    const { status, refresh } = useThreadFlowStatus('acme', threadId)

    await refresh()

    expect(status.value?.flowId).toBe('f1')
    expect(status.value?.flowId).toBe(threadFlowStatus([running, done], [])?.flowId)
  })

  test('AC-3: refresh reads the overview of the selected flow', async () => {
    const threadId = 't-ac3'
    const running = flow({ id: 'f1', state: 'RUNNING', createdAt: '2026-12-20T10:00:00Z' })
    const done = flow({ id: 'f2', state: 'COMPLETED', createdAt: '2026-12-20T11:00:00Z' })
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([running, done]))
    install({ get })

    await useThreadFlowStatus('acme', threadId).refresh()

    expect(get).toHaveBeenCalledWith('/projects/acme/flows/f1/overview')
  })

  test('a stopped flow carries what the overview says about a retry; an older API says nothing', async () => {
    const stopped = flow({ state: 'STOPPED', stopReason: 'step_failed', endedAt: '2026-12-20T11:00:00Z' })
    for (const [facts, expected] of [
      [{ retryJobId: 'j9', retryBlocked: null }, { retryJobId: 'j9', retryBlocked: null }],
      [{ retryJobId: null, retryBlocked: 'job_gone' }, { retryJobId: null, retryBlocked: 'job_gone' }],
      [{}, { retryJobId: null, retryBlocked: null }],
    ] as const) {
      expect(threadFlowStatus([stopped], [], facts)).toMatchObject({ kind: 'stopped', endedAt: '2026-12-20T11:00:00Z', ...expected })
    }
  })

  test('AC-4: a rejected overview keeps the selected flow with no current job', async () => {
    const threadId = 't-ac4'
    const running = flow({ id: 'f1', state: 'RUNNING' })
    const get = jest.fn(async (path: string): Promise<unknown> => {
      if (path.endsWith('/overview')) throw new Error('overview down')
      return page([running])
    })
    install({ get })
    const { status, refresh } = useThreadFlowStatus('acme', threadId)

    await refresh()

    expect(status.value?.flowId).toBe('f1')
    expect(status.value?.currentJobId).toBeNull()
  })

  test('AC-5: a rejected flow list read leaves status null', async () => {
    const threadId = 't-ac5'
    let failList = false
    const get = jest.fn(async (path: string): Promise<unknown> => {
      if (path.endsWith('/overview')) return overview()
      if (failList) throw new Error('list down')
      return page([flow()])
    })
    install({ get })
    const { status, refresh } = useThreadFlowStatus('acme', threadId)

    await refresh()
    expect(status.value).not.toBeNull()

    failList = true
    await refresh()

    expect(status.value).toBeNull()
  })

  test('AC-6: a viewer without fleet.flow.read reads no flow list', async () => {
    const threadId = 't-ac6'
    const get = jest.fn(async (): Promise<unknown> => page([flow()]))
    install({ get, held: false })

    await useThreadFlowStatus('acme', threadId).refresh()

    expect(listCalls(get)).toBe(0)
  })

  test('AC-16: a rejected overview leaves stepStartedAt null', async () => {
    const threadId = 't-ac16'
    const running = flow({ id: 'f1', state: 'RUNNING' })
    const get = jest.fn(async (path: string): Promise<unknown> => {
      if (path.endsWith('/overview')) throw new Error('overview down')
      return page([running])
    })
    install({ get })
    const { status, refresh } = useThreadFlowStatus('acme', threadId)

    await refresh()

    expect(status.value?.stepStartedAt).toBeNull()
  })

  test('AC-17: a rejected flow list read emits no toast', async () => {
    const threadId = 't-ac17'
    const get = jest.fn(async (): Promise<unknown> => { throw new Error('list down') })
    const h = install({ get })
    const { status, refresh } = useThreadFlowStatus('acme', threadId)

    await refresh()

    expect(status.value).toBeNull()
    expect(h.useAppToast).not.toHaveBeenCalled()
    expect(h.toast.error).not.toHaveBeenCalled()
    expect(h.toast.success).not.toHaveBeenCalled()
  })

  test('AC-18: a viewer without fleet.flow.read has a null status', async () => {
    const threadId = 't-ac18'
    const h = install({ held: false })
    const { status, refresh } = useThreadFlowStatus('acme', threadId)
    status.value = threadFlowStatus([flow()], [])
    expect(status.value).not.toBeNull()

    await refresh()

    expect(status.value).toBeNull()
    expect(listCalls(h.get)).toBe(0)
  })

  test('AC-19: a viewer without fleet.flow.read reads no overview', async () => {
    const threadId = 't-ac19'
    const get = jest.fn(async (): Promise<unknown> => page([flow()]))
    install({ get, held: false })

    await useThreadFlowStatus('acme', threadId).refresh()

    expect(get.mock.calls.filter(([path]) => String(path).endsWith('/overview'))).toHaveLength(0)
  })

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
    await Vue.nextTick()
  }

  test('B7: a live flow on page two is selected and counted', async () => {
    const threadId = 't-b7'
    const completed = Array.from({ length: 20 }, (_, index) => flow({
      id: `done-${index}`, state: 'COMPLETED', createdAt: `2026-12-20T10:${String(index).padStart(2, '0')}:00Z`,
    }))
    const olderLive = flow({ id: 'live-old', state: 'RUNNING', createdAt: '2026-12-19T10:00:00Z' })
    const secondLive = flow({ id: 'live-older', state: 'WAITING_ANSWER', createdAt: '2026-12-19T09:00:00Z' })
    const get = jest.fn(async (path: string): Promise<unknown> => {
      if (path.endsWith('/overview')) return overview()
      if (path.includes('current=2')) {
        return { records: [olderLive, secondLive], total: 22, current: 2, size: 20, hasNext: false, hasPrev: true }
      }
      return { records: completed, total: 22, current: 1, size: 20, hasNext: true, hasPrev: false }
    })
    install({ get })
    const { status, refresh } = useThreadFlowStatus('acme', threadId)

    await refresh()

    expect(get).toHaveBeenCalledWith(`/projects/acme/flows?current=2&size=20&threadId=${threadId}`)
    expect(get).toHaveBeenCalledWith('/projects/acme/flows/live-old/overview')
    expect(status.value?.flowId).toBe('live-old')
    expect(status.value?.kind).toBe('running')
    expect(status.value?.liveCount).toBe(2)
  })

  test('B6: a start replacing the list during a pending overview starts a fresh read and blocks the old commit', async () => {
    const threadId = 't-b6-race'
    const oldFlow = flow({ id: 'f-old', state: 'RUNNING', createdAt: '2026-12-20T10:00:00Z' })
    const newFlow = flow({ id: 'f-new', state: 'RUNNING', createdAt: '2026-12-20T11:00:00Z', repoId: 'r2' })
    const lists = [page([oldFlow]), page([newFlow])]
    const overviews = new Map<string, Array<(value: unknown) => void>>()
    const get = jest.fn((path: string): Promise<unknown> => {
      if (path.endsWith('/overview')) {
        return new Promise((resolve) => {
          const pending = overviews.get(path) ?? []
          pending.push(resolve)
          overviews.set(path, pending)
        })
      }
      return Promise.resolve(lists.shift() ?? page([newFlow]))
    })
    install({ get })
    const state = useThreadFlowStatus('acme', threadId)
    const release = (path: string, value: unknown): void => {
      const pending = overviews.get(path)
      expect(pending?.length).toBeGreaterThan(0)
      for (const resolve of pending?.splice(0) ?? []) resolve(value)
    }

    const first = state.refresh()
    await flush()
    expect(get).toHaveBeenCalledWith('/projects/acme/flows/f-old/overview')

    useThreadFlows('acme', threadId).recordCreated(newFlow)
    const second = state.refresh()
    await flush()
    expect(listCalls(get)).toBe(2)
    expect(get).toHaveBeenCalledWith('/projects/acme/flows/f-new/overview')

    release('/projects/acme/flows/f-new/overview', overview())
    await second
    await flush()
    expect(state.status.value?.flowId).toBe('f-new')

    release('/projects/acme/flows/f-old/overview', overview())
    await first
    await flush()
    expect(state.status.value?.flowId).toBe('f-new')
  })

  test('B6: a list replacement during a pending overview queues its own fresh read', async () => {
    const threadId = 't-b6-queue'
    const oldFlow = flow({ id: 'f-old', state: 'RUNNING', createdAt: '2026-12-20T10:00:00Z' })
    const newFlow = flow({ id: 'f-new', state: 'STOPPED', createdAt: '2026-12-20T11:00:00Z', repoId: 'r2' })
    const lists = [page([oldFlow]), page([newFlow])]
    const overviews = new Map<string, Array<(value: unknown) => void>>()
    const get = jest.fn((path: string): Promise<unknown> => {
      if (path.endsWith('/overview')) {
        return new Promise((resolve) => {
          const pending = overviews.get(path) ?? []
          pending.push(resolve)
          overviews.set(path, pending)
        })
      }
      return Promise.resolve(lists.shift() ?? page([newFlow]))
    })
    install({ get })
    const state = useThreadFlowStatus('acme', threadId)
    const release = (path: string, value: unknown): void => {
      for (const resolve of overviews.get(path)?.splice(0) ?? []) resolve(value)
    }

    const first = state.refresh()
    await flush()
    useThreadFlows('acme', threadId).recordCreated(newFlow)
    release('/projects/acme/flows/f-old/overview', overview())
    await first
    await flush()

    expect(listCalls(get)).toBe(2)
    expect(get).toHaveBeenCalledWith('/projects/acme/flows/f-new/overview')
    release('/projects/acme/flows/f-new/overview', overview())
    await flush()
    expect(state.status.value?.flowId).toBe('f-new')
    expect(state.status.value?.kind).toBe('stopped')
  })
})

describe('useThreadFlowStatusDriver', () => {
  test('AC-7: appending a system message triggers a refresh', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac7'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow()]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { unmount } = mountDriver('acme', threadId, messages)

    await settle()
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(listCalls(get)).toBe(1)
    get.mockClear()

    messages.value = [...messages.value, { role: 'system', content: 'Flow f1 started.' } as ChatMessageDto]
    await Vue.nextTick()
    await settle()

    expect(listCalls(get)).toBe(1)
    unmount()
  })

  test('AC-8: three notifyFleetJob calls inside two seconds start one refresh in the window', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac8'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow()]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { driver, unmount } = mountDriver('acme', threadId, messages)

    await settle()
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    get.mockClear()

    driver.notifyFleetJob()
    await jest.advanceTimersByTimeAsync(500)
    driver.notifyFleetJob()
    await jest.advanceTimersByTimeAsync(500)
    driver.notifyFleetJob()
    await settle()

    expect(listCalls(get)).toBe(1)

    await jest.advanceTimersByTimeAsync(1_000)
    await settle()
    expect(listCalls(get)).toBe(2)
    unmount()
  })

  test('AC-9: notifyFleetJob on a stopped flow does not refresh', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac9'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow({ state: 'STOPPED' })]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('acme', threadId)
    const { driver, unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(status.value?.kind).toBe('stopped')
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    get.mockClear()

    driver.notifyFleetJob()
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()

    expect(listCalls(get)).toBe(0)
    unmount()
  })

  test('AC-10: notifyResync on a stopped flow refreshes', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac10'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow({ state: 'STOPPED' })]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('acme', threadId)
    const { driver, unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(status.value?.kind).toBe('stopped')
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    get.mockClear()

    driver.notifyResync()
    await settle()

    expect(listCalls(get)).toBe(1)
    unmount()
  })

  test('AC-11: a running flow refreshes every 20 seconds', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac11'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow()]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('acme', threadId)
    const { unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(status.value?.kind).toBe('running')
    get.mockClear()

    await jest.advanceTimersByTimeAsync(20_000)
    await settle()

    expect(listCalls(get)).toBe(1)
    unmount()
  })

  test('US-004 AC-10: an approval-waiting flow refreshes after 20 seconds', async () => {
    jest.useFakeTimers()
    const waiting = flow({ state: 'PENDING', approval: { mode: 'REQUEST', approverId: null, approvedAt: null, approvalRequestId: 'ask1' } })
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([waiting]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('web', 't-approval')
    const { unmount } = mountDriver('web', 't-approval', messages)

    await settle()
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(status.value?.kind).toBe('approval')
    get.mockClear()

    await jest.advanceTimersByTimeAsync(20_000)
    await settle()

    expect(listCalls(get)).toBe(1)
    unmount()
  })

  test('AC-12: a done flow causes no refresh over 60 seconds', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac12'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow({ state: 'COMPLETED' })]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('acme', threadId)
    const { unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(status.value?.kind).toBe('done')
    get.mockClear()

    await jest.advanceTimersByTimeAsync(60_000)
    await settle()

    expect(listCalls(get)).toBe(0)
    unmount()
  })

  test('AC-13: after unmount advancing 60 seconds causes no refresh', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac13'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow()]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('acme', threadId)
    const { unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(status.value?.kind).toBe('running')
    get.mockClear()
    unmount()

    await jest.advanceTimersByTimeAsync(60_000)
    await settle()

    expect(listCalls(get)).toBe(0)
  })

  test('AC-14: gaining fleet.flow.read after mount triggers a refresh', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac14'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow()]))
    const h = install({ get, held: false })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(listCalls(get)).toBe(0)

    h.canRead.value = true
    await Vue.nextTick()
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()

    expect(listCalls(get)).toBe(1)
    unmount()
  })

  test('AC-15: losing fleet.flow.read clears the status', async () => {
    jest.useFakeTimers()
    const threadId = 't-ac15'
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow()]))
    const h = install({ get, held: true })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('acme', threadId)
    const { unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(status.value?.kind).toBe('running')

    h.canRead.value = false
    await Vue.nextTick()

    expect(status.value).toBeNull()
    unmount()
  })

  // F1 (review round 1): a read that was already in flight when the permission was revoked must
  // not write status back afterwards.
  test('F1: revoking fleet.flow.read while the list read is pending keeps status null', async () => {
    jest.useFakeTimers()
    const threadId = 't-f1-list'
    let releaseList!: (value: unknown) => void
    const get = jest.fn((path: string): Promise<unknown> => path.endsWith('/overview')
      ? Promise.resolve(overview())
      : new Promise((resolve) => { releaseList = resolve }))
    const h = install({ get, held: true })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('acme', threadId)
    const { unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(listCalls(get)).toBe(1)

    h.canRead.value = false
    await Vue.nextTick()
    expect(status.value).toBeNull()

    releaseList(page([flow()]))
    await settle()
    await Vue.nextTick()

    expect(status.value).toBeNull()
    unmount()
  })

  test('F1: revoking fleet.flow.read while the overview read is pending keeps status null', async () => {
    jest.useFakeTimers()
    const threadId = 't-f1-overview'
    let releaseOverview!: (value: unknown) => void
    const get = jest.fn((path: string): Promise<unknown> => path.endsWith('/overview')
      ? new Promise((resolve) => { releaseOverview = resolve })
      : Promise.resolve(page([flow()])))
    const h = install({ get, held: true })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { status } = useThreadFlowStatus('acme', threadId)
    const { unmount } = mountDriver('acme', threadId, messages)

    await settle()
    expect(status.value).toBeNull()

    h.canRead.value = false
    await Vue.nextTick()
    expect(status.value).toBeNull()

    releaseOverview(overview())
    await settle()
    await Vue.nextTick()

    expect(status.value).toBeNull()
    unmount()
  })

  test('AC-1: null status ignores fleet job events after the initial read', async () => {
    jest.useFakeTimers()
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { driver, unmount } = mountDriver('acme', 't-null-jobs', messages)

    await settle()
    expect(listCalls(get)).toBe(1)
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    get.mockClear()

    driver.notifyFleetJob()
    driver.notifyFleetJob()
    driver.notifyFleetJob()
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()

    expect(listCalls(get)).toBe(0)
    unmount()
  })

  test('AC-2: a system message recovers a null status', async () => {
    jest.useFakeTimers()
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { unmount } = mountDriver('acme', 't-null-note', messages)

    await settle()
    expect(listCalls(get)).toBe(1)
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    get.mockClear()

    messages.value = [...messages.value, { role: 'system', content: 'Flow started.' } as ChatMessageDto]
    await Vue.nextTick()
    await settle()

    expect(listCalls(get)).toBe(1)
    unmount()
  })

  test('AC-3: resync recovers a null status', async () => {
    jest.useFakeTimers()
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { driver, unmount } = mountDriver('acme', 't-null-resync', messages)

    await settle()
    expect(listCalls(get)).toBe(1)
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    get.mockClear()

    driver.notifyResync()
    await settle()

    expect(listCalls(get)).toBe(1)
    unmount()
  })

  test('AC-4: a running status refreshes on a fleet job event', async () => {
    jest.useFakeTimers()
    const get = jest.fn(async (path: string): Promise<unknown> =>
      path.endsWith('/overview') ? overview() : page([flow()]))
    install({ get })
    const messages = Vue.ref<ChatMessageDto[]>([])
    const { driver, unmount } = mountDriver('acme', 't-running-job', messages)

    await settle()
    await jest.advanceTimersByTimeAsync(2_000)
    await settle()
    get.mockClear()

    driver.notifyFleetJob()
    await settle()

    expect(listCalls(get)).toBe(1)
    unmount()
  })
})
