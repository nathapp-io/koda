import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ApiError, extractApiError } from '~/composables/useApi'
import { inboxHref } from '~/lib/approval-requests'
import { loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FleetFlowDto, FleetFlowOverviewDto } from '~/lib/fleet-flows'

const flow = (state = 'RUNNING'): FleetFlowDto => ({
  id: 'flow-1', projectId: 'p-1', repoId: 'r-1', threadId: null, entry: 'THREAD',
  createdBy: { type: 'USER', id: 'creator' }, branch: 'feature/branch', specSha: 'sha', pinnedRunnerId: null,
  roles: { reviewer: 'reviewer', supervisor: 'supervisor' }, costCapUsd: '10.0000', spentUsd: '2.0000',
  state, approval: null, uiMockGap: null, uiMockGapAcked: false, stopReason: null, stopDetail: null, endedAt: null,
  createdAt: '2026-01-02T03:04:05.000Z', features: [], url: '/web/flows/flow-1',
})
const overview: FleetFlowOverviewDto = { repo: null, ticketRef: null, jobs: [], truncated: false, unknownCostCount: 0 }

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

interface HeldFacade {
  held: (key: string) => { requestId: string; fingerprint: string } | null
  hold: (key: string, request: { requestId: string; fingerprint: string }) => void
  release: (key: string) => void
  isHeld: (key: string, fingerprint: string) => boolean
}

/** One real useHeldRequests module, shared between the mounts of one test as one browser tab would share it. */
function newHeldModule() {
  const module = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
  const exports = module as unknown as { useHeldRequests: () => HeldFacade; requestFingerprint: (value: unknown) => string }
  return { export: module, store: exports.useHeldRequests(), requestFingerprint: exports.requestFingerprint }
}

async function mountPage(options: {
  state?: string
  allowed?: boolean
  /** The flow route id the page reads (US-003 holds are keyed per flow). */
  flowId?: string
  /** web-ux-p1-fixes US-003: the tab's shared useHeldRequests module (a fresh real one by default). */
  held?: Record<string, unknown>
  /** The keys the caller holds, and what the overview says about a retry. */
  keys?: string[]
  overview?: Partial<FleetFlowOverviewDto>
  retry?: jest.Mock<() => Promise<{ kind: 'done'; flow: FleetFlowDto }>>
  polling?: { start: jest.Mock; stop: jest.Mock }
  stop?: jest.Mock<() => Promise<{ kind: 'done'; flow: FleetFlowDto } | { kind: 'pending'; request: { permissionKey: string; id: string } }>>
  get?: jest.Mock<() => Promise<FleetFlowDto>>
} = {}) {
  const flowId = options.flowId ?? 'flow-1'
  const get = options.get ?? jest.fn<() => Promise<FleetFlowDto>>().mockResolvedValue(flow(options.state))
  const overviewGet = jest.fn<() => Promise<FleetFlowOverviewDto>>().mockResolvedValue({ ...overview, ...options.overview })
  const retry = options.retry ?? jest.fn<() => Promise<{ kind: 'done'; flow: FleetFlowDto }>>().mockResolvedValue({ kind: 'done', flow: flow() })
  const polling = options.polling ?? { start: jest.fn(), stop: jest.fn() }
  const has = (key: string): boolean => options.keys ? options.keys.includes(key) : key === 'fleet.flow.stop' && (options.allowed ?? true)
  const stop = options.stop ?? jest.fn<() => Promise<{ kind: 'done'; flow: FleetFlowDto } | { kind: 'pending'; request: { permissionKey: string; id: string } }>>().mockResolvedValue({ kind: 'done', flow: flow('STOPPED') })
  const success = jest.fn()
  const error = jest.fn()
  const toast = { success, error }
  const confirm = jest.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const mounted = mountSfc(webFile('pages', '[project]', 'flows', '[id].vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'web', id: flowId } }),
      useI18n: () => ({ t: (key: string) => key, te: () => true }),
      useAppToast: () => toast,
      useConfirm: () => ({ confirm }),
      useFleetFlows: () => ({ get, overview: overviewGet, stop, retry }),
      useProjectMemberNames: () => ({ members: [], load: jest.fn<() => Promise<void>>().mockResolvedValue(undefined), nameOf: () => null }),
      useProjectPermissions: () => ({ permissions: { value: { has } } }),
    },
    alias: {
      '~/composables/useFleetFlows': { useFleetFlows: () => ({ get, overview: overviewGet, stop, retry }) },
      '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ ...polling, runNow: async () => undefined, isActive: () => false }) },
      '~/composables/useApi': { ApiError, extractApiError },
      '~/composables/useProjectMemberNames': { useProjectMemberNames: () => ({ members: [], load: jest.fn<() => Promise<void>>().mockResolvedValue(undefined), nameOf: () => null }) },
      '~/composables/usePermissions': { useProjectPermissions: () => ({ permissions: { value: { has } } }) },
      ...(options.held === undefined ? {} : { '~/composables/useHeldRequests': options.held }),
    },
    components: {
      LoadingState: { template: '<div>loading</div>' },
      Button: { inheritAttrs: false, props: ['variant', 'size'], template: `<button v-bind="$attrs" :data-variant="variant || 'default'" :data-size="size"><slot /></button>` },
      FlowFeatureSection: { template: '<article />' },
      PageHeader: { template: '<header><slot name="actions" /></header>', props: ['title', 'subtitle'] },
      NuxtLink: { template: '<a :href="to"><slot /></a>', props: ['to'] },
    },
  })
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  return { mounted, get, stop, success, error, confirm, retry, polling }
}

async function clickStop(mounted: Awaited<ReturnType<typeof mountPage>>['mounted']): Promise<void> {
  const button = mounted.find('button').find(node => mounted.textOf(node) === 'fleet.flows.stop.button')
  if (!button) throw new Error('Stop button not found')
  ;(button.props.onClick as (() => void) | undefined)?.()
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

describe('fleet flow Stop action (US-008)', () => {
  test('AC-1 Stop appears for a live flow with permission', async () => {
    const page = await mountPage()
    expect(page.mounted.find('button').some(node => page.mounted.textOf(node) === 'fleet.flows.stop.button')).toBe(true)
    page.mounted.unmount()
  })

  test('AC-2 Stop is hidden without permission and flow header remains visible', async () => {
    const page = await mountPage({ allowed: false })
    expect(page.mounted.find('button')).toHaveLength(0)
    expect(page.mounted.text()).toContain('feature/branch')
    expect(page.mounted.text()).toContain('$2.00 / $10.00')
    page.mounted.unmount()
  })

  test('AC-3 Stop is hidden for completed flow', async () => {
    const page = await mountPage({ state: 'COMPLETED' })
    expect(page.mounted.find('button')).toHaveLength(0)
    page.mounted.unmount()
  })

  test('AC-3 stop requests styled destructive confirmation with complete copy', async () => {
    const page = await mountPage()
    await clickStop(page.mounted)
    expect(page.confirm).toHaveBeenCalledTimes(1)
    expect(page.confirm).toHaveBeenCalledWith({
      title: 'fleet.flows.stop.confirm',
      body: 'fleet.flows.stop.confirmBody',
      confirmLabel: 'fleet.flows.stop.button',
      destructive: true,
    })
    page.mounted.unmount()
  })

  test('AC-4 declining confirmation does not call stop', async () => {
    const page = await mountPage()
    page.confirm.mockResolvedValue(false)
    await clickStop(page.mounted)
    expect(page.confirm).toHaveBeenCalled()
    expect(page.stop).not.toHaveBeenCalled()
    page.mounted.unmount()
  })

  test('AC-5 confirms stop, reports done and reloads the flow', async () => {
    const page = await mountPage()
    await clickStop(page.mounted)
    expect(page.stop).toHaveBeenCalledWith('flow-1')
    expect(page.success).toHaveBeenCalledWith('fleet.flows.toast.stopped')
    expect(page.get).toHaveBeenCalledTimes(2)
    page.mounted.unmount()
  })

  test('AC-6 and AC-9 pending stop links to approvals and reloads the flow', async () => {
    const stop = jest.fn<() => Promise<{ kind: 'pending'; request: { permissionKey: string; id: string } }>>().mockResolvedValue({ kind: 'pending', request: { permissionKey: 'fleet.flow.stop', id: 'req-1' } })
    const page = await mountPage({ stop })
    await clickStop(page.mounted)
    expect(page.success).toHaveBeenCalledWith('fleet.flows.toast.approvalRequested')
    expect(page.mounted.find('a').some(node => node.props.href === inboxHref('web', 'req-1'))).toBe(true)
    expect(page.get).toHaveBeenCalledTimes(2)
    page.mounted.unmount()
  })

  test.each([403, 404, 409])('AC-7/8 refused stop with %i shows extracted error and reloads', async (status) => {
    const stop = jest.fn<() => Promise<{ kind: 'done'; flow: FleetFlowDto }>>().mockRejectedValue(new ApiError(status, 'Stop refused'))
    const page = await mountPage({ stop })
    await clickStop(page.mounted)
    expect(page.error).toHaveBeenCalledWith(extractApiError(new ApiError(status, 'Stop refused')))
    expect(page.get).toHaveBeenCalledTimes(2)
    page.mounted.unmount()
  })
})

describe('web-ux-p1-fixes US-003: a pending flow stop is held', () => {
  const pendingStop = (id = 'req-1') =>
    jest.fn<() => Promise<{ kind: 'pending'; request: { permissionKey: string; id: string } }>>()
      .mockResolvedValue({ kind: 'pending', request: { permissionKey: 'fleet.flow.stop', id } })

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }

  const stopButton = (mounted: Awaited<ReturnType<typeof mountPage>>['mounted']) =>
    mounted.find('button').find(node => mounted.textOf(node) === 'fleet.flows.stop.button')

  test('AC-7: after a pending stop the Stop button is disabled and clicking it opens no second confirmation', async () => {
    const page = await mountPage({ stop: pendingStop() })
    await clickStop(page.mounted)

    expect(page.stop).toHaveBeenCalledTimes(1)
    expect(page.confirm).toHaveBeenCalledTimes(1)
    const button = stopButton(page.mounted)
    expect(button).toBeDefined()
    expect(button?.props.disabled).toBe(true)

    // Even if the disabled control's handler runs (a stub does not block it), it must not ask again.
    ;(button?.props.onClick as (() => void) | undefined)?.()
    await settle()
    expect(page.confirm).toHaveBeenCalledTimes(1)
    expect(page.stop).toHaveBeenCalledTimes(1)
    page.mounted.unmount()
  })

  test('AC-10 and AC-11: a pending stop holds its request; a rejected stop on another flow toasts extractApiError and holds nothing', async () => {
    const shared = newHeldModule()

    const first = await mountPage({ stop: pendingStop('req-9'), held: shared.export })
    await clickStop(first.mounted)
    expect(shared.store.held('fleet.flow.stop:flow-1')).toEqual({
      requestId: 'req-9',
      fingerprint: shared.requestFingerprint({}),
    })
    first.mounted.unmount()

    const failure = new ApiError(409, 'Stop refused')
    const rejecting = jest.fn<() => Promise<{ kind: 'done'; flow: FleetFlowDto }>>().mockRejectedValue(failure)
    const second = await mountPage({ flowId: 'flow-2', stop: rejecting, held: shared.export })
    await clickStop(second.mounted)
    expect(second.error).toHaveBeenCalledWith(extractApiError(failure))
    expect(shared.store.held('fleet.flow.stop:flow-2')).toBeNull()
    second.mounted.unmount()
  })
})

describe('fleet flow Retry step', () => {
  const stopped = (): FleetFlowDto => ({ ...flow('STOPPED'), stopReason: 'step_failed', endedAt: '2026-01-02T04:00:00.000Z' })
  const press = async (mounted: Awaited<ReturnType<typeof mountPage>>['mounted']): Promise<void> => {
    const button = mounted.find('button').find(node => mounted.textOf(node) === 'fleet.flows.retry.button')
    if (!button) throw new Error('Retry button not found')
    ;(button.props.onClick as () => void)()
    for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => { setImmediate(resolve) })
  }

  test('retries the offered job and follows the flow again', async () => {
    const get = jest.fn<() => Promise<FleetFlowDto>>().mockResolvedValueOnce(stopped()).mockResolvedValue(flow('RUNNING'))
    const page = await mountPage({ get, keys: ['fleet.job.requeue'], overview: { retryJobId: 'j1', retryBlocked: null } })
    expect(page.polling.start).not.toHaveBeenCalled()
    await press(page.mounted)
    expect(page.retry).toHaveBeenCalledWith('flow-1', 'j1', '2026-01-02T04:00:00.000Z')
    expect(page.confirm).not.toHaveBeenCalled()
    expect(page.polling.start).toHaveBeenCalledTimes(1)
    expect(page.mounted.text()).not.toContain('fleet.flows.retry.button')
    page.mounted.unmount()
  })

  test('says what blocks a retry, and shows neither to a caller without the key', async () => {
    const get = () => jest.fn<() => Promise<FleetFlowDto>>().mockResolvedValue(stopped())
    const blocked = await mountPage({ get: get(), keys: ['fleet.job.requeue'], overview: { retryJobId: null, retryBlocked: 'several_features' } })
    expect(blocked.mounted.text()).toContain('fleet.flows.retry.blocked.several_features')
    expect(blocked.mounted.find('button')).toHaveLength(0)
    blocked.mounted.unmount()
    const viewer = await mountPage({ get: get(), keys: [], overview: { retryJobId: 'j1', retryBlocked: null } })
    expect(viewer.mounted.text()).not.toContain('fleet.flows.retry')
    viewer.mounted.unmount()
  })
})
