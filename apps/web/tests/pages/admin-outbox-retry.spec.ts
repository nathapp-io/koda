import { describe, test, expect, jest } from '@jest/globals'
import { ApiError, extractApiError } from '../../composables/useApi'
import * as apiModule from '../../composables/useApi'
import { inboxHref } from '~/lib/approval-requests'
import { loadSourceModule, mountSfc, webFile, type FakeNode } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'

const page = webFile('pages', 'admin', 'outbox.vue')
const row = (status = 'dead') => ({
  id: 'row-1', projectId: 'p1', type: 'ticket_event', eventId: 'evt-9', payload: {}, headers: null,
  status, attempts: 1, nextAttemptAt: null, leaseUntil: null, owner: null, lastError: null,
  publishedAt: null, createdAt: '2026-01-01', updatedAt: '2026-01-01',
})
const pendingRequest = { id: 'approval-1', permissionKey: 'outbox.retry' }
const tick = async () => { for (let i = 0; i < 4; i++) { await new Promise(resolve => setImmediate(resolve)); await Promise.resolve() } }

function mountOutbox(get: jest.Mock, post: jest.Mock, keys: string[] = ['outbox.retry'], held?: Record<string, unknown>) {
  const toast = toastRecorder()
  const app = mountSfc(page, {
    components: uiStubs,
    alias: {
      '~/composables/useApi': apiModule,
      ...(held === undefined ? {} : { '~/composables/useHeldRequests': held }),
    },
    globals: {
      useI18n: () => enI18n(), useAppToast: () => toast,
      useApi: () => ({ $api: { get, post } }),
      useGlobalPermissions: () => globalPermissionsStub(keys),
    },
  })
  return { app, toast }
}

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
function retryButtons(app: ReturnType<typeof mountSfc>): FakeNode[] {
  return app.find('button').filter((button: FakeNode) => app.textOf(button) === enI18n().t('outbox.retry.action'))
}
async function clickRetry(app: ReturnType<typeof mountSfc>) {
  const button = retryButtons(app)[0]
  if (!button) throw new Error('Retry button not found')
  await (button.props.onClick as () => Promise<void>)()
  await tick()
}

describe('/admin/outbox retry', () => {
  test('AC-4: dead rows render retry action with global permission', async () => {
    const { app } = mountOutbox(jest.fn(async () => ({ items: [row()], total: 1 })), jest.fn(async () => undefined))
    await tick()
    expect(retryButtons(app)).toHaveLength(1)
    app.unmount()
  })

  test('AC-5: pending rows render retry action with global permission', async () => {
    const get = jest.fn(async () => ({ items: [row('pending')], total: 1 }))
    const { app } = mountOutbox(get, jest.fn(async () => undefined))
    await tick()
    const select = app.one('select')
    ;(select?.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'pending' } })
    await tick()
    expect(get).toHaveBeenLastCalledWith('/admin/outbox', { query: { status: 'pending' } })
    expect(retryButtons(app)).toHaveLength(1)
    app.unmount()
  })

  test('AC-6: no retry permission hides the action', async () => {
    const { app } = mountOutbox(jest.fn(async () => ({ items: [row()], total: 1 })), jest.fn(async () => undefined), [])
    await tick()
    expect(retryButtons(app)).toHaveLength(0)
    app.unmount()
  })

  test.each(['processing', 'published'])('AC-7: %s rows do not render retry action', async (status) => {
    const { app } = mountOutbox(jest.fn(async () => ({ items: [row(status)], total: 1 })), jest.fn(async () => undefined))
    await tick()
    expect(retryButtons(app)).toHaveLength(0)
    app.unmount()
  })

  test('AC-8: clicking row action posts row id, not eventId', async () => {
    const post = jest.fn(async () => undefined)
    const { app } = mountOutbox(jest.fn(async () => ({ items: [row()], total: 1 })), post)
    await tick()
    await clickRetry(app)
    expect(post).toHaveBeenCalledWith('/admin/outbox/row-1/retry')
    app.unmount()
  })

  test('AC-9 and AC-10: completed retry toasts success and reloads current dead filter', async () => {
    const get = jest.fn(async () => ({ items: [row()], total: 1 }))
    const { app, toast } = mountOutbox(get, jest.fn(async () => undefined))
    await tick()
    await clickRetry(app)
    expect(toast.successes).toContain(enI18n().t('outbox.retry.done'))
    expect(get).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenLastCalledWith('/admin/outbox', { query: { status: 'dead' } })
    app.unmount()
  })

  test('AC-11 and AC-12: pending retry toasts and does not reload', async () => {
    const get = jest.fn(async () => ({ items: [row()], total: 1 }))
    const { app, toast } = mountOutbox(get, jest.fn(async () => pendingRequest))
    await tick()
    await clickRetry(app)
    expect(toast.successes).toContain(enI18n().t('outbox.retry.pending'))
    expect(get).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test.each(['403 Forbidden', '404 Not found', '409 Outbox event is processing; only dead or pending events can be retried', 'network error'])(
    'AC-13 and AC-14: rejected retry %s reports error without reload', async (failure) => {
      const message = failure.slice(failure.indexOf(' ') + 1)
      const get = jest.fn(async () => ({ items: [row()], total: 1 }))
      const post = jest.fn(async () => { throw failure.startsWith('network') ? new Error(message) : new ApiError(Number(failure.slice(0, 3)), message) })
      const { app, toast } = mountOutbox(get, post)
      await tick()
      await clickRetry(app)
      expect(toast.errors).toContain(message)
      expect(get).toHaveBeenCalledTimes(1)
      app.unmount()
    },
  )

  test('AC-15: no permission still preserves read-only row rendering', async () => {
    const { app } = mountOutbox(jest.fn(async () => ({ items: [row()], total: 1 })), jest.fn(async () => undefined), [])
    await tick()
    expect(app.text()).toContain('ticket_event')
    app.unmount()
  })
})

describe('web-ux-p1-fixes US-003: a pending outbox retry is held per event', () => {
  const pendingRetry = (id = 'approval-1') => ({ id, permissionKey: 'outbox.retry' })

  test('AC-8: after a pending retry the row Retry control is disabled and the row shows outbox.retry.heldRow with the request ID', async () => {
    const get = jest.fn(async () => ({ items: [row()], total: 1 }))
    const post = jest.fn(async () => pendingRetry('approval-1'))
    const { app, toast } = mountOutbox(get, post)
    await tick()
    await clickRetry(app)

    expect(post).toHaveBeenCalledTimes(1)
    // The pending toast keeps its existing copy.
    expect(toast.successes).toContain(enI18n().t('outbox.retry.pending'))
    const retry = retryButtons(app)[0]
    expect(retry?.props.disabled).toBe(true)
    expect(app.text()).toContain(enI18n().t('outbox.retry.heldRow', { id: 'approval-1' }))
    // The row's inbox link names the request.
    const inboxLink = app.find('x-stub-stub').find(node => node.props['data-stub'] === 'nuxt-link')
    expect(inboxLink?.props.to).toBe(inboxHref(null, 'approval-1'))

    // Even if the disabled control's handler runs, it sends nothing again.
    await (retry?.props.onClick as () => Promise<void>)()
    await tick()
    expect(post).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test('AC-9: Retry on a different dead event stays enabled after that pending retry', async () => {
    const items = [row(), { ...row(), id: 'row-2', eventId: 'evt-2' }]
    const get = jest.fn(async () => ({ items, total: 2 }))
    const post = jest.fn(async () => pendingRetry('approval-1'))
    const { app } = mountOutbox(get, post)
    await tick()
    await clickRetry(app)

    const buttons = retryButtons(app)
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.props.disabled).toBe(true)
    expect(buttons[1]?.props.disabled).toBe(false)
    app.unmount()
  })

  test('AC-10 and AC-11: a pending retry holds its row; a rejected retry toasts extractApiError and holds nothing', async () => {
    const shared = newHeldModule()

    const first = mountOutbox(
      jest.fn(async () => ({ items: [row()], total: 1 })),
      jest.fn(async () => pendingRetry('approval-1')),
      ['outbox.retry'],
      shared.export,
    )
    await tick()
    await clickRetry(first.app)
    expect(shared.store.held('outbox.retry:row-1')).toEqual({
      requestId: 'approval-1',
      fingerprint: shared.requestFingerprint({}),
    })
    first.app.unmount()

    const failure = new ApiError(409, 'Outbox event is processing; only dead or pending events can be retried')
    const second = mountOutbox(
      jest.fn(async () => ({ items: [{ ...row(), id: 'row-2', eventId: 'evt-2' }], total: 1 })),
      jest.fn(async () => { throw failure }),
      ['outbox.retry'],
      shared.export,
    )
    await tick()
    await clickRetry(second.app)
    expect(second.toast.errors).toEqual([extractApiError(failure)])
    expect(shared.store.held('outbox.retry:row-2')).toBeNull()
    second.app.unmount()
  })
})

describe('web-ux-p1-fixes F1: a row retry already on the wire is not sent twice', () => {
  test('F1: two rapid retries of the same row race into one request and the control is disabled while in flight', async () => {
    let release: ((value: unknown) => void) | undefined
    const post = jest.fn(() => new Promise<unknown>((resolve) => { release = resolve }))
    const get = jest.fn(async () => ({ items: [row()], total: 1 }))
    const { app, toast } = mountOutbox(get, post)
    await tick()

    const button = retryButtons(app)[0]
    if (button === undefined) throw new Error('Retry button not found')
    const click = button.props.onClick as () => Promise<void>
    const first = click()
    const second = click()
    await tick()

    expect(post).toHaveBeenCalledTimes(1)
    expect(retryButtons(app)[0]?.props.disabled).toBe(true)

    release?.(pendingRequest)
    await first
    await second
    await tick()
    expect(post).toHaveBeenCalledTimes(1)
    expect(toast.successes).toContain(enI18n().t('outbox.retry.pending'))
    app.unmount()
  })

  test('F1: the in-flight guard clears after a rejected retry so the row can be retried again', async () => {
    let reject: ((reason: unknown) => void) | undefined
    const post = jest.fn(() => new Promise<unknown>((_resolve, rejectPromise) => { reject = rejectPromise }))
    const get = jest.fn(async () => ({ items: [row()], total: 1 }))
    const { app, toast } = mountOutbox(get, post)
    await tick()

    const button = retryButtons(app)[0]
    if (button === undefined) throw new Error('Retry button not found')
    const first = (button.props.onClick as () => Promise<void>)()
    await tick()
    expect(retryButtons(app)[0]?.props.disabled).toBe(true)

    reject?.(new ApiError(409, 'Outbox event is processing; only dead or pending events can be retried'))
    await first
    await tick()

    expect(toast.errors).toContain('Outbox event is processing; only dead or pending events can be retried')
    const after = retryButtons(app)[0]
    expect(after?.props.disabled).toBe(false)
    // The guard is cleared, so a second click reaches the API again.
    void (after?.props.onClick as () => Promise<void>)()
    await tick()
    expect(post).toHaveBeenCalledTimes(2)
    app.unmount()
  })
})
