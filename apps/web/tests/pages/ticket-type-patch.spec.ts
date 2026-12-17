import { describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { uiStubs } from '../helpers/fleet-harness'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'

const inert = { render: () => null }
const activity = defineComponent({
  emits: ['update:edit-description'],
  setup(_props, { emit }) { return () => h('button', { 'data-testid': 'clear-description', onClick: () => emit('update:edit-description', '') }) },
})
const ticket = { id: 't1', ref: 'KODA-7', title: 'Ticket', description: 'Initial description', type: 'TASK', priority: 'HIGH', status: 'CREATED', createdAt: '2026-01-01T00:00:00Z', labels: [], links: [] }

function mountTicketPage(answer: () => Promise<unknown> = async () => undefined) {
  useHeldRequests().release('ticket.update:koda/KODA-7')
  const patch = jest.fn(answer)
  const success = jest.fn()
  const error = jest.fn()
  const header = defineComponent({
    props: ['ticket', 'editing', 'editType', 'editTitle'],
    emits: ['start-edit', 'update:edit-type', 'update:edit-title', 'update:edit-priority', 'update:edit-description', 'save'],
    setup(_props, { emit }) {
      return () => h('div', { 'data-editing': String(_props.editing), 'data-edit-title': _props.editTitle }, [
        h('button', { 'data-testid': 'edit-ticket', onClick: () => emit('start-edit') }),
        h('button', { 'data-testid': 'choose-question', onClick: () => emit('update:edit-type', 'QUESTION') }),
        h('button', { 'data-testid': 'edit-title', onClick: () => emit('update:edit-title', 'Changed') }),
        h('button', { 'data-testid': 'edit-priority', onClick: () => emit('update:edit-priority', 'CRITICAL') }),
        h('button', { 'data-testid': 'save-ticket', onClick: () => emit('save') }),
      ])
    },
  })
  const oldWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: jest.fn(), removeEventListener: jest.fn() } })
  const app = mountSfc(webFile('pages', '[project]', 'tickets', '[ref].vue'), {
    components: uiStubs,
    globals: {
      useRoute: () => ({ params: { project: 'koda', ref: 'KODA-7' } }),
      useI18n: () => ({ t: (key: string, params?: { id?: string }) => `${key}${params?.id ? `:${params.id}` : ''}` }),
      useHead: () => undefined,
      useApi: () => ({ $api: { get: async () => [], patch } }),
      useAppToast: () => ({ success, error }),
      useAsyncData: (key: string) => ({ data: ref(key === 'ticket-koda-KODA-7' ? ticket : []), pending: ref(false), error: ref(null), refresh: async () => undefined }),
      useNuxtData: () => ({ data: ref(null) }),
      useProjectEvents: () => undefined,
      // The page reads `pending` off this composable too (its next-step loader waits for the keys).
      // US-006: the page's edit gate (ticket.update) is what this fixture drives.
      useProjectPermissions: () => projectPermissionsStub(['ticket.update']),
    },
    alias: {
      '~/components/TicketHeader.vue': header,
      '~/components/TicketActivity.vue': activity,
      '~/components/TicketProperties.vue': inert,
      '~/components/TicketFleetRuns.vue': inert,
      '~/components/TicketWatchButton.vue': inert,
      '~/composables/useHeldRequests': { useHeldRequests, requestFingerprint },
    },
  })
  return { app, patch, success, error, restoreWindow: () => {
    if (oldWindow === undefined) delete (globalThis as { window?: Window }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: oldWindow })
  } }
}

const pendingUpdate: ApprovalRequestSummary = { id: 'request-7', permissionKey: 'ticket.update', projectId: 'p1', actorType: 'USER', actorId: 'u1', onBehalfOfType: null, onBehalfOfId: null, origin: 'rest', redeem: false, requiredMode: 'human', status: 'pending', satisfiedBy: null, approverType: null, approverId: null, expiresAt: null, decidedAt: null, settledAt: null, createdAt: '2026-01-01T00:00:00Z' }

describe('Ticket type patch', () => {
  const click = (app: ReturnType<typeof mountTicketPage>['app'], id: string): void => {
    const handler = app.one(`[data-testid="${id}"]`)?.props.onClick as (() => void) | undefined
    handler?.()
  }

  test('AC-5/6/11: pending update keeps the edit open and blocks the same PATCH', async () => {
    const m = mountTicketPage(async () => pendingUpdate)
    try {
      click(m.app, 'edit-ticket')
      click(m.app, 'edit-title')
      click(m.app, 'save-ticket')
      await Promise.resolve()
      expect(m.patch).toHaveBeenCalledTimes(1)
      expect(m.success).toHaveBeenCalledWith('tickets.toast.updatePendingApproval:request-7')
      expect(m.success).not.toHaveBeenCalledWith('tickets.toast.updated')
      expect(m.app.one('[data-editing="true"]')?.props['data-edit-title']).toBe('Changed')
      click(m.app, 'save-ticket')
      await Promise.resolve()
      expect(m.patch).toHaveBeenCalledTimes(1)
    }
    finally { m.app.unmount(); m.restoreWindow() }
  })

  test('AC-7/8/9: sends only changed fields, including an empty description', async () => {
    const m = mountTicketPage()
    try {
      click(m.app, 'edit-ticket')
      click(m.app, 'edit-title')
      click(m.app, 'save-ticket')
      await Promise.resolve()
      expect(m.patch.mock.calls[0]?.[1]).toEqual({ title: 'Changed' })
      click(m.app, 'edit-ticket')
      click(m.app, 'edit-title')
      click(m.app, 'edit-priority')
      click(m.app, 'save-ticket')
      await Promise.resolve()
      expect(m.patch.mock.calls[1]?.[1]).toEqual({ title: 'Changed', priority: 'CRITICAL' })
      click(m.app, 'edit-ticket')
      click(m.app, 'clear-description')
      click(m.app, 'save-ticket')
      await Promise.resolve()
      expect(m.patch.mock.calls[2]?.[1]).toEqual({ description: '' })
    }
    finally { m.app.unmount(); m.restoreWindow() }
  })

  test('AC-12/13: rejected update reports extracted error and holds nothing', async () => {
    const m = mountTicketPage(async () => { throw new Error('denied') })
    try {
      click(m.app, 'edit-ticket')
      click(m.app, 'edit-title')
      click(m.app, 'save-ticket')
      await Promise.resolve()
      expect(m.error).toHaveBeenCalledWith('denied')
      expect(useHeldRequests().held('ticket.update:koda/KODA-7')).toBeNull()
    }
    finally { m.app.unmount(); m.restoreWindow() }
  })

  // The window replacement must come back even when an assertion throws, or every later spec in this
  // worker inherits it (order-dependent failures).
  test('AC-2: choosing QUESTION sends QUESTION in the ticket PATCH body', async () => {
    const { app, patch, restoreWindow } = mountTicketPage()
    try {
      click(app, 'edit-ticket')
      click(app, 'choose-question')
      click(app, 'save-ticket')
      await Promise.resolve()
      expect(patch).toHaveBeenCalledWith('/projects/koda/tickets/KODA-7', expect.objectContaining({ type: 'QUESTION' }))
    }
    finally {
      app.unmount()
      restoreWindow()
    }
  })

  test('AC-10: saving without changes sends no PATCH and closes the edit form', async () => {
    const { app, patch, restoreWindow } = mountTicketPage()
    try {
      click(app, 'edit-ticket')
      click(app, 'save-ticket')
      await Promise.resolve()
      expect(patch).not.toHaveBeenCalled()
      expect(app.one('[data-editing="false"]')).toBeDefined()
    }
    finally {
      app.unmount()
      restoreWindow()
    }
  })
})
