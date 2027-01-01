/**
 * US-007 — the ticket page's Dispatch link follows the ticket's finished plan: a RUN from the
 * plan's repo, feature and result branch when one is ready, a PLAN as before when none is.
 */
import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { fakeAsyncData, resetAsyncCalls } from '../helpers/permission-nav'

const g = globalThis as Record<string, unknown>
const baseTicket = { id: 't1', ref: 'WEB-3', title: 'Ticket title', type: 'BUG', priority: 'HIGH', status: 'CREATED', createdAt: '2026-10-01T00:00:00.000Z', links: [] }
const job = (command: string, extra: Record<string, unknown> = {}) => ({
  id: 'j1', command, state: 'COMPLETED', repoId: 'r1', queuedAt: '2026-10-01T00:00:00.000Z',
  feature: 'feature-x', resultBranch: null, threadId: null, resultPrUrl: null, ...extra,
})

type Options = { keys?: string[]; jobs?: unknown }
function byId(app: Mounted, id: string): FakeNode | undefined { return app.find(`[data-testid="${id}"]`)[0] }

function mountTicketPage(options: Options = {}): { app: Mounted } {
  const opts: Options = options
  const keys = ref(opts.keys ?? [])
  const get = jest.fn(async (path: string) => {
    if (path === '/me/permissions') return { scope: 'project', projectSlug: 'web', keys: keys.value }
    if (path === '/projects/web/tickets/WEB-3') return { ...baseTicket }
    if (path === '/projects/web/tickets/WEB-3/links') return []
    if (path === '/projects/web/labels') return []
    if (path === '/projects/web/fleet/repos') return { records: [{ id: 'r1' }] }
    if (path === '/projects/web/tickets/WEB-3/fleet-jobs') return opts.jobs ?? []
    if (path === '/projects/web/threads') return { items: [] }
    return {}
  })
  g.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() }
  g.useAsyncData = fakeAsyncData
  const header = loadSfc(webFile('components', 'TicketHeader.vue'), { ref, computed, watch, onMounted, onBeforeUnmount, useI18n: () => ({ ...enI18n(), locale: ref('en') }) })
  const app = mountSfc(webFile('pages', '[project]', 'tickets', '[ref].vue'), {
    components: uiStubs,
    globals: {
      ref, computed, watch, onMounted, onBeforeUnmount,
      useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useApi: () => ({ $api: { get, post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }),
      useAsyncData: fakeAsyncData,
      useNuxtData: () => ({ data: ref(null) }),
      useProjectPermissions: () => ({ permissions: computed(() => ({ has: (key: string) => keys.value.includes(key) })), pending: ref(false), error: ref(null), refresh: async () => undefined }),
      useProjectEvents: () => undefined,
      useRoute: () => ({ params: { project: 'web', ref: 'WEB-3' } }),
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
  return { app }
}
async function settle(): Promise<void> { for (let i = 0; i < 8; i += 1) { await new Promise(resolve => setImmediate(resolve)); await Vue.nextTick() } }
afterEach(() => { delete g.useAsyncData; delete g.window; resetAsyncCalls() })

const DISPATCH_KEYS = ['fleet.job.dispatch', 'fleet.ticket-job.read']

describe('ticket page Dispatch link follows the ready plan (US-007)', () => {
  test('AC-7: a completed PLAN with a later FAILED RUN dispatches a RUN from the plan', async () => {
    const jobs = [
      job('PLAN', { id: 'plan', queuedAt: '2026-10-01T00:00:00Z', resultBranch: 'feat/x' }),
      job('RUN', { id: 'failed-run', state: 'FAILED', queuedAt: '2026-10-02T00:00:00Z' }),
    ]
    const { app } = mountTicketPage({ keys: DISPATCH_KEYS, jobs })
    await settle()
    const link = byId(app, 'ticket-fleet-dispatch')
    expect(link).toBeDefined()
    expect(link?.props.to).toEqual({
      path: '/web/fleet/dispatch',
      query: { command: 'RUN', repoId: 'r1', feature: 'feature-x', ref: 'feat/x', tickets: 'WEB-3' },
    })
    app.unmount()
  })

  test('AC-8: without jobs the link proposes a PLAN', async () => {
    const { app } = mountTicketPage({ keys: DISPATCH_KEYS, jobs: [] })
    await settle()
    const link = byId(app, 'ticket-fleet-dispatch')
    expect(link).toBeDefined()
    expect(link?.props.to).toEqual({
      path: '/web/fleet/dispatch',
      query: { command: 'PLAN', tickets: 'WEB-3', feature: 'web-3-ticket-title' },
    })
    app.unmount()
  })
})
