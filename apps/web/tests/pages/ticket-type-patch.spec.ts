import { describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { uiStubs } from '../helpers/fleet-harness'

const inert = { render: () => null }
const ticket = { id: 't1', ref: 'KODA-7', title: 'Ticket', type: 'TASK', priority: 'HIGH', status: 'CREATED', createdAt: '2026-01-01T00:00:00Z', labels: [], links: [] }

function mountTicketPage() {
  const patch = jest.fn(async (_path: string, _body: Record<string, unknown>) => undefined)
  const header = defineComponent({
    props: ['ticket', 'editing', 'editType'],
    emits: ['start-edit', 'update:edit-type', 'save'],
    setup(_props, { emit }) {
      return () => h('div', { 'data-editing': String(_props.editing) }, [
        h('button', { 'data-testid': 'edit-ticket', onClick: () => emit('start-edit') }),
        h('button', { 'data-testid': 'choose-question', onClick: () => emit('update:edit-type', 'QUESTION') }),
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
      useI18n: () => ({ t: (key: string) => key }),
      useHead: () => undefined,
      useApi: () => ({ $api: { get: async () => [], patch } }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useAsyncData: (key: string) => ({ data: ref(key === 'ticket-koda-KODA-7' ? ticket : []), pending: ref(false), error: ref(null), refresh: async () => undefined }),
      useNuxtData: () => ({ data: ref(null) }),
      useProjectEvents: () => undefined,
      // The page reads `pending` off this composable too (its next-step loader waits for the keys).
      useProjectPermissions: () => projectPermissionsStub([]),
    },
    alias: {
      '~/components/TicketHeader.vue': header,
      '~/components/TicketActivity.vue': inert,
      '~/components/TicketProperties.vue': inert,
      '~/components/TicketFleetRuns.vue': inert,
      '~/components/TicketWatchButton.vue': inert,
    },
  })
  return { app, patch, restoreWindow: () => {
    if (oldWindow === undefined) delete (globalThis as { window?: Window }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: oldWindow })
  } }
}

describe('Ticket type patch', () => {
  const click = (app: ReturnType<typeof mountTicketPage>['app'], id: string): void => {
    const handler = app.one(`[data-testid="${id}"]`)?.props.onClick as (() => void) | undefined
    handler?.()
  }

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
