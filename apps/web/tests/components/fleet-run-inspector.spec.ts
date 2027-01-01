import { describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { inboxHref } from '~/lib/approval-requests'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'

/** The held-request store's specifier inside the SFC; mount-sfc would re-instantiate it per mount. */
const HELD = '~/composables/useHeldRequests'

interface HeldFacade {
  held: (key: string) => { requestId: string; fingerprint: string } | null
  hold: (key: string, request: { requestId: string; fingerprint: string }) => void
  release: (key: string) => void
  isHeld: (key: string, fingerprint: string) => boolean
}

interface HeldModule {
  export: Record<string, unknown>
  store: HeldFacade
  requestFingerprint: (value: unknown) => string
}

/** One real useHeldRequests module: two mounts given the same one share state, as two mounts in one tab do. */
function newHeldModule(): HeldModule {
  const module = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
  const exports = module as unknown as { useHeldRequests: () => HeldFacade; requestFingerprint: (value: unknown) => string }
  return { export: module, store: exports.useHeldRequests(), requestFingerprint: exports.requestFingerprint }
}

/**
 * US-004: the inspector's own focus successor is covered by `focus-successor.spec.ts`; this suite
 * aliases the helper so the confirmations it drives never reach for a document.
 */
const focusById = jest.fn(() => true)

interface Answers {
  /** The shared held-request store; a fresh one per mount by default (mount-sfc isolates modules). */
  held?: HeldModule
  /** `approvals.get(id)` answer to the reconcile; pending for every id by default. */
  approval?: (id: string) => unknown
  /** What the gated cancel write answers; may throw to reject. */
  cancel?: () => unknown
  /** What the gated requeue write answers; may throw to reject. */
  requeue?: () => unknown
}

async function inspect(overrides: Record<string, unknown>, keys: string[] = [], answers: Answers = {}) {
  // The fields the inspector reads: a faithful (if partial) job, with no cancellation requested yet.
  const detail = { id: 'job', command: 'RUN', state: 'RUNNING', requestedById: 'other', repoId: 'r1', cancelRequestedAt: null, ...overrides }
  const toast = toastRecorder()
  const held = answers.held ?? newHeldModule()
  const pending = (permissionKey: string, id: string) => ({ permissionKey, status: 'pending', id })
  const cancel = jest.fn(async () => (answers.cancel ? answers.cancel() : pending('fleet.job.cancel', 'ask-1')))
  const approval = { id: 'ask-1', status: 'pending' }
  const getApproval = answers.approval ?? (() => approval)
  const requeue = jest.fn(async () => (answers.requeue ? answers.requeue() : {}))
  const get = jest.fn(async () => detail)
  const app = mountSfc(webFile('components', 'fleet', 'FleetRunInspector.vue'), {
    alias: {
      '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: async (id: string) => getApproval(id) }) },
      '~/lib/focus-target': { focusById, focusFirstInvalid: () => false },
      [HELD]: held.export,
    },
    components: uiStubs,
    props: { slug: 'web', summary: detail },
    globals: {
      useAuth: () => ({ user: ref({ id: 'me' }) }),
      useI18n: enI18n,
      useAppToast: () => toast,
      useProjectPermissions: () => ({ permissions: ref(new Set(keys)) }),
      useFleetJobs: () => ({ get, cancel, requeue }),
    },
  })
  const find = (id: string) => app.one(`[data-testid="${id}"]`)
  const click = async (id: string) => {
    await (find(id)?.props.onClick as () => unknown)()
    await new Promise(resolve => setImmediate(resolve))
  }
  await new Promise(resolve => setImmediate(resolve))
  return { app, approval, detail, cancel, requeue, get, toast, click, find, held }
}

/** The request a pending answer for `job` holds under `key`. */
const REQUEUE_KEY = 'fleet.job.requeue:job'
const CANCEL_KEY = 'fleet.job.cancel:job'

describe('run history inspector', () => {
  test('AC-4: a CRASHED THREAD job does not offer Retry to a permission holder', async () => {
    const run = await inspect({ command: 'THREAD', state: 'CRASHED' }, ['fleet.job.requeue'])
    expect(run.find('run-retry')).toBeUndefined()
    run.app.unmount()
  })

  test('only the requester or an operator can cancel, and approval stays pending', async () => {
    const reader = await inspect({})
    expect(reader.find('run-cancel')).toBeUndefined()
    reader.app.unmount()
    const owner = await inspect({ requestedById: 'me' })
    await owner.click('run-cancel')
    expect(owner.cancel).not.toHaveBeenCalled()
    await owner.click('run-confirm')
    expect(owner.cancel).toHaveBeenCalledWith('job')
    expect(owner.app.text()).toContain('ask-1')
    expect(owner.find('run-cancel')).toBeUndefined()
    owner.approval.status = 'rejected'
    owner.app.setProps({ summary: { ...owner.detail } })
    await new Promise(resolve => setImmediate(resolve))
    expect(owner.find('run-cancel')).toBeDefined()
    expect(owner.app.text()).not.toContain('ask-1')
    owner.app.unmount()
  })

  test('retry uses detail to exclude invalid config edits and requires confirmation', async () => {
    const invalid = await inspect({ state: 'FAILED', configEdit: { mode: 'edit', result: { outcome: 'invalid' } } }, ['fleet.job.requeue'])
    expect(invalid.find('run-retry')).toBeUndefined()
    invalid.app.unmount()
    const failed = await inspect({ state: 'FAILED' }, ['fleet.job.requeue'])
    await failed.click('run-retry')
    expect(failed.requeue).not.toHaveBeenCalled()
    await failed.click('run-confirm')
    expect(failed.requeue).toHaveBeenCalledWith('job')
    expect(failed.app.emitted('changed')).toHaveLength(1)
    failed.app.unmount()
  })

  test('review needs a safe URL, a valid PR number and permission', async () => {
    for (const url of ['http://example.org/o/r/pull/1', 'https://example.org/o/r/pull/2147483648', 'javascript:alert(1)']) {
      const row = await inspect({ state: 'COMPLETED', resultPrUrl: url }, ['fleet.job.dispatch'])
      expect(row.find('run-review')).toBeUndefined()
      row.app.unmount()
    }
    const row = await inspect({ state: 'COMPLETED', resultPrUrl: 'https://example.org/o/r/pull/1' })
    expect(row.find('run-review')).toBeUndefined()
    row.app.unmount()
  })

  // ─── web-ux-p1-fixes US-001: a pending retry or cancel is held, not reported as done ───

  test('AC-5: a pending retry toasts the approval request and never the requeued copy', async () => {
    const run = await inspect({ state: 'FAILED' }, ['fleet.job.requeue'], {
      requeue: () => ({ permissionKey: 'fleet.job.requeue', status: 'pending', id: 'ask-r1' }),
      approval: id => ({ id, status: 'pending' }),
    })
    await run.click('run-retry')
    await run.click('run-confirm')
    expect(run.requeue).toHaveBeenCalledWith('job')
    expect(run.toast.successes).toEqual(['Retry pending approval: ask-r1'])
    expect(run.toast.successes).not.toContain('Job requeued')
    run.app.unmount()
  })

  test('AC-6: a caught retry shows no Retry control and a notice linking the request to the inbox', async () => {
    const run = await inspect({ state: 'FAILED' }, ['fleet.job.requeue'], {
      requeue: () => ({ permissionKey: 'fleet.job.requeue', status: 'pending', id: 'ask-r1' }),
      approval: id => ({ id, status: 'pending' }),
    })
    await run.click('run-retry')
    await run.click('run-confirm')
    expect(run.find('run-retry')).toBeUndefined()
    expect(run.find('run-retry-pending')?.props.to).toBe(inboxHref('web', 'ask-r1'))
    expect(run.app.text()).toContain('ask-r1')
    run.app.unmount()
  })

  test('AC-7: a pending-aware retry that returned a dispatch result still toasts the requeued copy', async () => {
    const failed = await inspect({ state: 'FAILED' }, ['fleet.job.requeue'])
    await failed.click('run-retry')
    await failed.click('run-confirm')
    expect(failed.toast.successes).toEqual(['Job requeued'])
    expect(failed.toast.errors).toEqual([])
    expect(failed.held.store.held(REQUEUE_KEY)).toBeNull()
    failed.app.unmount()
  })

  test('AC-8: the follow-up load still FAILED keeps the retry hold and its notice', async () => {
    const run = await inspect({ state: 'FAILED' }, ['fleet.job.requeue'], {
      requeue: () => ({ permissionKey: 'fleet.job.requeue', status: 'pending', id: 'ask-r1' }),
      approval: id => ({ id, status: 'pending' }),
    })
    const loadsBefore = run.get.mock.calls.length
    await run.click('run-retry')
    await run.click('run-confirm')
    // confirm() reloads the job right after the pending answer.
    expect(run.get.mock.calls.length).toBe(loadsBefore + 1)
    expect(run.held.store.held(REQUEUE_KEY)).toEqual({ requestId: 'ask-r1', fingerprint: '{}' })
    expect(run.find('run-retry')).toBeUndefined()
    expect(run.app.text()).toContain('ask-r1')
    run.app.unmount()
  })

  test('AC-9: a hold outlives the unmounted inspector, so reopening it shows the notice and no Cancel', async () => {
    const shared = newHeldModule()
    const first = await inspect({ requestedById: 'me' }, [], {
      held: shared,
      cancel: () => ({ permissionKey: 'fleet.job.cancel', status: 'pending', id: 'ask-c1' }),
      approval: id => ({ id, status: 'pending' }),
    })
    await first.click('run-cancel')
    await first.click('run-confirm')
    expect(shared.store.held(CANCEL_KEY)).toEqual({ requestId: 'ask-c1', fingerprint: '{}' })
    first.app.unmount()

    // Collapsed and reopened: a second, separate inspector mount on the same tab store.
    const second = await inspect({ requestedById: 'me' }, [], {
      held: shared,
      approval: id => ({ id, status: 'pending' }),
    })
    expect(second.find('run-cancel')).toBeUndefined()
    expect(second.find('run-cancel-pending')?.props.to).toBe(inboxHref('web', 'ask-c1'))
    expect(second.app.text()).toContain('ask-c1')
    second.app.unmount()
  })

  test('AC-10: a rejected re-read of a held cancel restores Cancel and clears the hold', async () => {
    const shared = newHeldModule()
    shared.store.hold(CANCEL_KEY, { requestId: 'ask-c1', fingerprint: shared.requestFingerprint({}) })
    const run = await inspect({ requestedById: 'me' }, [], {
      held: shared,
      approval: id => ({ id, status: 'rejected' }),
    })
    expect(run.find('run-cancel')).toBeDefined()
    expect(shared.store.held(CANCEL_KEY)).toBeNull()
    expect(run.find('run-cancel-pending')).toBeUndefined()
    expect(run.app.text()).not.toContain('ask-c1')
    run.app.unmount()
  })

  test('AC-12: a rejected cancel or requeue write toasts extractApiError(error), not the raw error', async () => {
    // An ofetch-style failure: the message lives in `data.message`, so `extractApiError` is what
    // turns it into text — `error.message` alone would be undefined.
    const error = { data: { message: 'Approval gate unavailable' } }
    for (const [action, state] of [['cancel', 'RUNNING'], ['requeue', 'FAILED']] as const) {
      const run = await inspect({ state }, ['fleet.job.cancel', 'fleet.job.requeue'], {
        cancel: () => { throw error },
        requeue: () => { throw error },
      })
      await run.click(action === 'cancel' ? 'run-cancel' : 'run-retry')
      await run.click('run-confirm')
      expect(run.toast.errors).toEqual([extractApiError(error)])
      expect(run.toast.errors).toEqual(['Approval gate unavailable'])
      expect(run.toast.successes).toEqual([])
      run.app.unmount()
    }
  })

  test('AC-13: a rejected cancel or requeue write holds nothing for either operation', async () => {
    for (const [action, state, key] of [
      ['cancel', 'RUNNING', CANCEL_KEY],
      ['requeue', 'FAILED', REQUEUE_KEY],
    ] as const) {
      const shared = newHeldModule()
      const other = key === CANCEL_KEY ? REQUEUE_KEY : CANCEL_KEY
      const run = await inspect({ state }, ['fleet.job.cancel', 'fleet.job.requeue'], {
        held: shared,
        cancel: () => { throw new Error('refused') },
        requeue: () => { throw new Error('refused') },
      })
      await run.click(action === 'cancel' ? 'run-cancel' : 'run-retry')
      await run.click('run-confirm')
      expect(shared.store.held(key)).toBeNull()
      expect(shared.store.held(other)).toBeNull()
      run.app.unmount()
    }
  })
})
