import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import type { FlowRetryTarget } from '~/composables/useFlowRetry'
import type { FlowWrite } from '~/composables/useFleetFlows'
import { permissionSet } from '~/lib/permissions'
import { loadSourceModule, mountSetup, webFile } from '../helpers/mount-sfc'

type Retry = ReturnType<typeof import('~/composables/useFlowRetry').useFlowRetry>
const TARGET: FlowRetryTarget = { flowId: 'f1', jobId: 'j1', stoppedAt: '2026-01-01T00:00:00Z' }
const settle = async (): Promise<void> => { for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve)) }

const mounted: { unmount: () => void }[] = []
afterEach(() => { mounted.splice(0).forEach(app => app.unmount()) })

/** One tab: its held requests outlive a remount. */
function tab() {
  const held = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
  const post = jest.fn(async (_flowId: string, _jobId: string, _stoppedAt: string): Promise<FlowWrite> => ({ kind: 'done', flow: {} as never }))
  const toast = { success: jest.fn(), error: jest.fn() }
  const reload = jest.fn(async () => undefined)
  const target = ref<FlowRetryTarget | null>(TARGET)
  const mount = (keys: string[] = ['fleet.job.requeue']): Retry => {
    const mod = loadSourceModule(webFile('composables', 'useFlowRetry.ts'), {
      useI18n: () => ({ t: (key: string) => key }), useAppToast: () => toast,
    }, {
      '~/composables/useHeldRequests': held,
      '~/composables/useFleetFlows': { useFleetFlows: () => ({ retry: post }) },
      '~/composables/usePermissions': { useProjectPermissions: () => ({ permissions: ref(permissionSet(keys)) }) },
      '~/composables/useApi': { extractApiError: (error: Error) => error.message },
    })
    let api!: Retry
    mounted.push(mountSetup(() => { api = (mod.useFlowRetry as typeof import('~/composables/useFlowRetry').useFlowRetry)('acme', () => target.value, reload) }))
    return api
  }
  return { mount, post, toast, reload, target }
}

describe('useFlowRetry', () => {
  test('sends the failed job, says it runs again and reloads', async () => {
    const t = tab()
    const api = t.mount()
    await api.retry()
    expect(t.post).toHaveBeenCalledWith('f1', 'j1', '2026-01-01T00:00:00Z')
    expect(t.toast.success).toHaveBeenCalledWith('fleet.flows.retry.started')
    expect(t.reload).toHaveBeenCalledTimes(1)
    expect(api.busy.value).toBe(false)
  })

  test('a double press sends one request', async () => {
    const t = tab()
    const api = t.mount()
    await Promise.all([api.retry(), api.retry()])
    expect(t.post).toHaveBeenCalledTimes(1)
  })

  test('is not allowed without the requeue key, and sends nothing', async () => {
    const t = tab()
    const api = t.mount(['fleet.flow.create'])
    expect(api.allowed.value).toBe(false)
    await api.retry()
    expect(t.post).not.toHaveBeenCalled()
  })

  test('sends nothing when no retry is offered', async () => {
    const t = tab()
    t.target.value = null
    await t.mount().retry()
    expect(t.post).not.toHaveBeenCalled()
  })

  test('a refusal shows the API\'s text and reloads, because the page was out of date', async () => {
    const t = tab()
    t.post.mockRejectedValue(new Error('This step has changed. Reload the page.'))
    await t.mount().retry()
    expect(t.toast.error).toHaveBeenCalledWith('This step has changed. Reload the page.')
    expect(t.reload).toHaveBeenCalledTimes(1)
  })

  test('a held approval survives a remount and blocks a second request', async () => {
    const t = tab()
    t.post.mockResolvedValue({ kind: 'pending', request: { id: 'ask-1' } as never })
    await t.mount().retry()
    expect(t.toast.success).toHaveBeenCalledWith('fleet.flows.retry.pending')
    const again = t.mount()
    expect([again.held.value, again.requestId.value]).toEqual([true, 'ask-1'])
    await again.retry()
    expect(t.post).toHaveBeenCalledTimes(1)
  })

  test('the hold is for one stop: the same job failing again can be retried', async () => {
    const t = tab()
    t.post.mockResolvedValue({ kind: 'pending', request: { id: 'ask-1' } as never })
    const api = t.mount()
    await api.retry()
    t.target.value = { ...TARGET, stoppedAt: '2026-01-01T01:00:00Z' }
    await settle()
    expect([api.held.value, api.requestId.value]).toEqual([false, null])
    await api.retry()
    expect(t.post).toHaveBeenCalledTimes(2)
  })
})
