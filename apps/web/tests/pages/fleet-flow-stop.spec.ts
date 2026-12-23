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
  stop?: jest.Mock<() => Promise<{ kind: 'done'; flow: FleetFlowDto } | { kind: 'pending'; request: { permissionKey: string; id: string } }>>
  get?: jest.Mock<() => Promise<FleetFlowDto>>
} = {}) {
  const flowId = options.flowId ?? 'flow-1'
  const get = options.get ?? jest.fn<() => Promise<FleetFlowDto>>().mockResolvedValue(flow(options.state))
  const overviewGet = jest.fn<() => Promise<FleetFlowOverviewDto>>().mockResolvedValue(overview)
  const stop = options.stop ?? jest.fn<() => Promise<{ kind: 'done'; flow: FleetFlowDto } | { kind: 'pending'; request: { permissionKey: string; id: string } }>>().mockResolvedValue({ kind: 'done', flow: flow('STOPPED') })
  const success = jest.fn()
  const error = jest.fn()
  const toast = { success, error }
  const confirm = jest.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const mounted = mountSfc(webFile('pages', '[project]', 'flows', '[id].vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'web', id: flowId } }),
      useI18n: () => ({ t: (key: string) => key }),
      useAppToast: () => toast,
      useConfirm: () => ({ confirm }),
      useFleetFlows: () => ({ get, overview: overviewGet, stop }),
      useProjectMemberNames: () => ({ members: [], load: jest.fn<() => Promise<void>>().mockResolvedValue(undefined), nameOf: () => null }),
      useProjectPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'fleet.flow.stop' && (options.allowed ?? true) } } }),
    },
    alias: {
      '~/composables/useFleetFlows': { useFleetFlows: () => ({ get, overview: overviewGet, stop }) },
      '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ start: jest.fn(), stop: jest.fn(), runNow: async () => undefined, isActive: () => false }) },
      '~/composables/useApi': { ApiError, extractApiError },
      '~/composables/useProjectMemberNames': { useProjectMemberNames: () => ({ members: [], load: jest.fn<() => Promise<void>>().mockResolvedValue(undefined), nameOf: () => null }) },
      '~/composables/usePermissions': { useProjectPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'fleet.flow.stop' && (options.allowed ?? true) } } }) },
      ...(options.held === undefined ? {} : { '~/composables/useHeldRequests': options.held }),
    },
    components: {
      LoadingState: { template: '<div>loading</div>' },
      FlowFeatureSection: { template: '<article />' },
      PageHeader: { template: '<header><slot name="actions" /></header>', props: ['title', 'subtitle'] },
      NuxtLink: { template: '<a :href="to"><slot /></a>', props: ['to'] },
    },
  })
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  return { mounted, get, stop, success, error, confirm }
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
