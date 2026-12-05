import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { fakeAsyncData, resetAsyncCalls } from '../helpers/permission-nav'
import { useProjectPermissions } from '~/composables/usePermissions'

const g = globalThis as Record<string, unknown>
const ticket = { id: 't1', ref: 'WEB-1', title: 'Fix login', type: 'BUG', priority: 'HIGH', status: 'CREATED', createdAt: '2026-10-01T00:00:00.000Z', links: [] }
const threadHref = { path: '/web/threads/new', query: { ticket: 'WEB-3' } }
const repo = { records: [{ id: 'r1', owner: 'acme', name: 'app' }] }

function byTestId(app: Mounted, testId: string): FakeNode | undefined {
  return app.find(`[data-testid="${testId}"]`)[0]
}

function mountHeader(props: Record<string, unknown>): Mounted {
  return mountSfc(webFile('components', 'TicketHeader.vue'), {
    props: { ticket, editing: false, editTitle: '', editPriority: 'HIGH', editType: 'BUG', ...props },
    globals: { useI18n: () => ({ ...enI18n(), locale: ref('en') }) },
    components: uiStubs,
  })
}

function mountTicketPage(keys: string[] = [], over: { status?: string; fleetRepo?: boolean } = {}): { app: Mounted; get: jest.Mock } {
  const pageTicket = { ...ticket, status: over.status ?? 'CREATED' }
  const get = jest.fn(async (path: string) => {
    if (path === '/me/permissions') return { scope: 'project', projectSlug: 'web', keys }
    if (path === '/projects/web/tickets/WEB-1') return pageTicket
    if (path === '/projects/web/tickets/WEB-1/links') return []
    if (path === '/projects/web/labels') return []
    if (path === '/projects/web/fleet/repos') return over.fleetRepo ? repo : { records: [] }
    return {}
  })
  g.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() }
  g.useAsyncData = fakeAsyncData
  g.useApi = () => ({ $api: { get } })
  const header = loadSfc(webFile('components', 'TicketHeader.vue'), {
    ref, computed, watch, onMounted, onBeforeUnmount,
    useI18n: () => ({ ...enI18n(), locale: ref('en') }),
  })
  const app = mountSfc(webFile('pages', '[project]', 'tickets', '[ref].vue'), {
    components: uiStubs,
    globals: {
      ref, computed, watch, onMounted, onBeforeUnmount,
      useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useApi: () => ({ $api: { get, post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }),
      useAsyncData: fakeAsyncData,
      useNuxtData: () => ({ data: ref(null) }),
      useProjectPermissions,
      useProjectEvents: () => undefined,
      useRoute: () => ({ params: { project: 'web', ref: 'WEB-1' } }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
    },
    alias: {
      '~/components/TicketHeader.vue': { __esModule: true, default: header },
      '~/components/TicketActivity.vue': { __esModule: true, default: { template: '<div />' } },
      '~/components/TicketProperties.vue': { __esModule: true, default: { template: '<div />' } },
      '~/components/TicketFleetRuns.vue': { __esModule: true, default: { template: '<div data-testid="ticket-fleet-runs" />' } },
      '~/components/TicketWatchButton.vue': { __esModule: true, default: { template: '<div />' } },
    },
  })
  return { app, get }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

afterEach(() => {
  delete g.useAsyncData
  delete g.useApi
  delete g.window
  resetAsyncCalls()
})

describe('ticket start-thread link', () => {
  test('AC-1: header renders the target and translated label', () => {
    const app = mountHeader({ threadHref })
    const link = byTestId(app, 'ticket-start-thread')
    expect(link?.props.to).toEqual(threadHref)
    expect(link && app.textOf(link).trim()).toBe('Start thread')
    app.unmount()
  })

  test('AC-2: header hides link without a target or with null target', () => {
    for (const props of [{}, { threadHref: null }]) {
      const app = mountHeader(props)
      expect(byTestId(app, 'ticket-start-thread')).toBeUndefined()
      app.unmount()
    }
  })

  test('AC-3: header hides link while editing', () => {
    const app = mountHeader({ threadHref, editing: true })
    expect(byTestId(app, 'ticket-start-thread')).toBeUndefined()
    app.unmount()
  })

  test('AC-4: thread.create starts a thread from open ticket without fleet repo', async () => {
    const { app } = mountTicketPage(['thread.create'])
    await settle()
    expect(byTestId(app, 'ticket-start-thread')?.props.to).toEqual({ path: '/web/threads/new', query: { ticket: 'WEB-1' } })
    app.unmount()
  })

  test('AC-5: missing thread.create hides start-thread action', async () => {
    const { app } = mountTicketPage()
    await settle()
    expect(byTestId(app, 'ticket-start-thread')).toBeUndefined()
    app.unmount()
  })

  test('AC-6: CLOSED ticket cannot start a thread', async () => {
    const { app } = mountTicketPage(['thread.create'], { status: 'CLOSED' })
    await settle()
    expect(byTestId(app, 'ticket-start-thread')).toBeUndefined()
    app.unmount()
  })

  test('AC-7: REJECTED ticket cannot start a thread', async () => {
    const { app } = mountTicketPage(['thread.create'], { status: 'REJECTED' })
    await settle()
    expect(byTestId(app, 'ticket-start-thread')).toBeUndefined()
    app.unmount()
  })

  test('AC-8: start-thread and dispatch actions are both rendered when eligible', async () => {
    const { app } = mountTicketPage(['thread.create', 'fleet.job.dispatch'], { fleetRepo: true })
    await settle()
    expect(byTestId(app, 'ticket-start-thread')?.props.to).toEqual({ path: '/web/threads/new', query: { ticket: 'WEB-1' } })
    expect(byTestId(app, 'ticket-fleet-dispatch')).toBeDefined()
    app.unmount()
  })
})
