import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { fakeAsyncData, resetAsyncCalls } from '../helpers/permission-nav'

const g = globalThis as Record<string, unknown>
const baseTicket = { id: 't1', ref: 'WEB-3', title: 'Ticket title', type: 'BUG', priority: 'HIGH', status: 'CREATED', createdAt: '2026-10-01T00:00:00.000Z', links: [] }
const job = (command: string, extra: Record<string, unknown> = {}) => ({ id: 'j1', command, state: 'COMPLETED', repoId: 'r1', queuedAt: '2026-10-01T00:00:00.000Z', feature: 'feature-x', resultBranch: null, threadId: null, resultPrUrl: 'https://github.com/acme/app/pull/42', ...extra })

type Options = { keys?: string[]; status?: string; jobs?: unknown; threads?: unknown; links?: unknown; fleetRepo?: boolean; delayedLinks?: boolean; delayedPermissions?: boolean }
function byId(app: Mounted, id: string): FakeNode | undefined { return app.find(`[data-testid="${id}"]`)[0] }
function actionText(app: Mounted): string {
  const action = byId(app, 'ticket-primary-action')
  expect(action).toBeDefined()
  return action ? app.textOf(action) : ''
}
function mountTicketPage(options: Options = {}): { app: Mounted; get: jest.Mock; resolveLinks: () => void; resolvePermissions: () => void; changed: () => void } {
  const opts: Options = options
  const keys = ref(opts.delayedPermissions ? [] : opts.keys ?? [])
  const permissionPending = ref(opts.delayedPermissions === true)
  let releaseLinks: (() => void) | undefined
  const linksWait = opts.delayedLinks ? new Promise<void>((resolve) => { releaseLinks = resolve }) : Promise.resolve()
  let changedHandler: (() => void) | undefined
  const get = jest.fn(async (path: string) => {
    if (path === '/me/permissions') return { scope: 'project', projectSlug: 'web', keys: keys.value }
    if (path === '/projects/web/tickets/WEB-3') return { ...baseTicket, status: opts.status ?? 'CREATED' }
    if (path === '/projects/web/tickets/WEB-3/links') { await linksWait; return opts.links ?? [] }
    if (path === '/projects/web/labels') return []
    if (path === '/projects/web/fleet/repos') return opts.fleetRepo ? { records: [{ id: 'r1' }] } : { records: [] }
    if (path === '/projects/web/tickets/WEB-3/fleet-jobs') return opts.jobs ?? []
    if (path === '/projects/web/threads') return opts.threads ?? { items: [] }
    return {}
  })
  g.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() }
  g.useAsyncData = fakeAsyncData
  const header = loadSfc(webFile('components', 'TicketHeader.vue'), { ref, computed, watch, onMounted, onBeforeUnmount, useI18n: () => ({ ...enI18n(), locale: ref('en') }) })
  const fleetStub = { template: '<div data-testid="ticket-fleet-runs" />', emits: ['changed'], setup(_props: unknown, context: { emit: (event: string) => void }) { changedHandler = () => context.emit('changed'); return {} } }
  const app = mountSfc(webFile('pages', '[project]', 'tickets', '[ref].vue'), {
    components: uiStubs,
    globals: {
      ref, computed, watch, onMounted, onBeforeUnmount,
      useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useApi: () => ({ $api: { get, post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }),
      useAsyncData: fakeAsyncData,
      useNuxtData: () => ({ data: ref(null) }),
      useProjectPermissions: () => ({ permissions: computed(() => ({ has: (key: string) => keys.value.includes(key) && !permissionPending.value })), pending: permissionPending, error: ref(null), refresh: async () => undefined }),
      useProjectEvents: () => undefined,
      useRoute: () => ({ params: { project: 'web', ref: 'WEB-3' } }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
    },
    alias: {
      '~/components/TicketHeader.vue': { __esModule: true, default: header },
      '~/components/TicketActivity.vue': { __esModule: true, default: { template: '<div />' } },
      '~/components/TicketProperties.vue': { __esModule: true, default: { template: '<div />' } },
      '~/components/TicketFleetRuns.vue': { __esModule: true, default: fleetStub },
      '~/components/TicketWatchButton.vue': { __esModule: true, default: { template: '<div />' } },
    },
  })
  return {
    app, get,
    resolveLinks: () => releaseLinks?.(),
    resolvePermissions: () => { keys.value = opts.keys ?? []; permissionPending.value = false },
    changed: () => changedHandler?.(),
  }
}
function mountHeader(props: Record<string, unknown>): Mounted {
  return mountSfc(webFile('components', 'TicketHeader.vue'), {
    props: { ticket: baseTicket, editing: false, editTitle: '', editPriority: 'HIGH', editType: 'BUG', ...props },
    globals: { ref, computed, watch, onMounted, onBeforeUnmount, useI18n: () => ({ ...enI18n(), locale: ref('en') }) },
    components: uiStubs,
  })
}
async function settle(): Promise<void> { for (let i = 0; i < 8; i += 1) { await new Promise(resolve => setImmediate(resolve)); await Vue.nextTick() } }
afterEach(() => { delete g.useAsyncData; delete g.window; resetAsyncCalls() })

describe('ticket next-step page', () => {
  test('header renders nextStep before dispatch and hides it while editing', () => {
    const nextStep = { labelKey: 'fleet.tickets.next.writeSpec', href: { path: '/web/threads/new', query: { ticket: 'WEB-3' } } }
    const app = mountHeader({ nextStep, dispatchHref: { path: '/web/fleet/dispatch', query: {} } })
    expect(actionText(app)).toBe('Write a spec')
    const primary = byId(app, 'ticket-primary-action')
    const dispatch = byId(app, 'ticket-fleet-dispatch')
    expect(primary).toBeDefined()
    expect(dispatch).toBeDefined()
    expect(primary?.parent?.children.indexOf(primary)).toBeLessThan(dispatch?.parent?.children.indexOf(dispatch))
    app.unmount()
    const editing = mountHeader({ nextStep, editing: true })
    expect(byId(editing, 'ticket-primary-action')).toBeUndefined()
    editing.unmount()
  })
  test('AC-1: CREATED ticket with thread.create shows Write a spec', async () => { const { app } = mountTicketPage({ keys: ['thread.create'] }); await settle(); expect(actionText(app)).toBe('Write a spec'); expect(byId(app, 'ticket-primary-action')?.props.to).toEqual({ path: '/web/threads/new', query: { ticket: 'WEB-3' } }); app.unmount() })
  test('AC-2: without thread.create no primary action is rendered', async () => { const { app } = mountTicketPage(); await settle(); expect(byId(app, 'ticket-primary-action')).toBeUndefined(); app.unmount() })
  test('AC-3: CLOSED ticket has no primary action', async () => { const { app } = mountTicketPage({ keys: ['thread.create'], status: 'CLOSED' }); await settle(); expect(byId(app, 'ticket-primary-action')).toBeUndefined(); app.unmount() })
  test('AC-4: completed RUN with open PR shows Review PR', async () => { const { app } = mountTicketPage({ keys: ['fleet.ticket-job.read', 'fleet.job.dispatch'], jobs: [job('RUN')], links: [{ url: 'https://github.com/acme/app/pull/42', prNumber: 42, prState: 'open' }], fleetRepo: true }); await settle(); expect(actionText(app)).toBe('Review PR'); app.unmount() })
  test('AC-5: Review PR offers FIX dispatch with PR number', async () => { const { app } = mountTicketPage({ keys: ['fleet.ticket-job.read', 'fleet.job.dispatch'], jobs: [job('RUN')], links: [{ url: 'https://github.com/acme/app/pull/42', prNumber: 42, prState: 'open' }], fleetRepo: true }); await settle(); expect(byId(app, 'ticket-fix-pr')?.props.to).toEqual({ path: '/web/fleet/dispatch', query: { command: 'FIX', repoId: 'r1', prNumber: '42' } }); app.unmount() })
  test('AC-6: no dispatch permission hides Review action', async () => { const { app } = mountTicketPage({ keys: ['fleet.ticket-job.read'], jobs: [job('RUN')], links: [{ url: 'https://github.com/acme/app/pull/42', prNumber: 42, prState: 'open' }], fleetRepo: true }); await settle(); expect(byId(app, 'ticket-primary-action')).toBeUndefined(); app.unmount() })
  test('AC-7: completed PLAN shows Implement with RUN dispatch query', async () => { const { app } = mountTicketPage({ keys: ['fleet.ticket-job.read', 'fleet.job.dispatch'], jobs: [job('PLAN', { resultPrUrl: null })], fleetRepo: true }); await settle(); expect(actionText(app)).toBe('Implement'); expect(byId(app, 'ticket-primary-action')?.props.to).toEqual({ path: '/web/fleet/dispatch', query: { command: 'RUN', repoId: 'r1', feature: 'feature-x', tickets: 'WEB-3' } }); app.unmount() })
  test('AC-8: active linked thread shows Open spec thread', async () => { const { app } = mountTicketPage({ keys: ['thread.read'], threads: { items: [{ id: 'th1', status: 'ACTIVE' }] } }); await settle(); expect(actionText(app)).toBe('Open spec thread'); expect(byId(app, 'ticket-primary-action')?.props.to).toEqual({ path: '/web/threads/th1' }); app.unmount() })
  test('AC-9: without thread.read the page does not request threads', async () => { const { app, get } = mountTicketPage(); await settle(); expect(get.mock.calls.some(([path]) => path === '/projects/web/threads')).toBe(false); app.unmount() })
  test('AC-10: FleetRuns changed refetches fleet jobs', async () => { const { app, get, changed } = mountTicketPage({ keys: ['fleet.ticket-job.read'] }); await settle(); const initial = get.mock.calls.filter(([path]) => path === '/projects/web/tickets/WEB-3/fleet-jobs').length; changed(); await settle(); expect(get.mock.calls.filter(([path]) => path === '/projects/web/tickets/WEB-3/fleet-jobs').length).toBeGreaterThan(initial); app.unmount() })
  test('AC-11: links resolving after mount refresh Review PR step', async () => { const { app, resolveLinks } = mountTicketPage({ keys: ['fleet.ticket-job.read', 'fleet.job.dispatch'], jobs: [job('RUN')], links: [{ url: 'https://github.com/acme/app/pull/42', prNumber: 42, prState: 'open' }], fleetRepo: true, delayedLinks: true }); await settle(); resolveLinks(); await settle(); expect(actionText(app)).toBe('Review PR'); app.unmount() })
  test('AC-12: permissions resolving after mount loads Write a spec', async () => { const { app, resolvePermissions } = mountTicketPage({ delayedPermissions: true, keys: ['thread.create'] }); await settle(); expect(byId(app, 'ticket-primary-action')).toBeUndefined(); resolvePermissions(); await settle(); expect(actionText(app)).toBe('Write a spec'); app.unmount() })

  test('ticket run visibility alone does not grant a job destination', async () => {
    const { app } = mountTicketPage({ keys: ['fleet.ticket-job.read'], jobs: [job('RUN', { state: 'RUNNING' })] })
    await settle()
    expect(byId(app, 'ticket-primary-action')).toBeUndefined()
    app.unmount()
  })

  test('a published thread offers planning only with both grants', async () => {
    const threads = { items: [{ id: 'published', status: 'ACTIVE', worktrees: [{ specPublished: true }] }] }
    for (const allowed of [false, true]) {
      const keys = allowed ? ['thread.read', 'thread.plan', 'fleet.job.dispatch'] : ['thread.read']
      const { app } = mountTicketPage({ keys, threads })
      await settle()
      expect(actionText(app)).toBe(allowed ? 'Plan in thread' : 'Open spec thread')
      expect(byId(app, 'ticket-primary-action')?.props.to).toEqual({ path: '/web/threads/published' })
      app.unmount()
    }
  })

  // thread-grow-in-place US-015 AC-11: the published label reads the linked thread's first worktree, not the thread
  // row (which no longer carries `specPublished`).
  test('US-015 AC-11: the ticket page shows the published label for a linked thread whose worktrees[0].specPublished is true', async () => {
    const { app } = mountTicketPage({
      keys: ['thread.read'],
      threads: { items: [
        { id: 'published', status: 'ACTIVE', worktrees: [{ specPublished: true }] },
        { id: 'draft', status: 'ACTIVE', worktrees: [{ specPublished: false }] },
      ] },
    })
    await settle()

    const rowFor = (id: string): FakeNode | undefined =>
      app.find('[data-stub="nuxt-link"]').find(node => node.props.to === `/web/threads/${id}`)
    const published = rowFor('published')
    const draft = rowFor('draft')
    expect(published).toBeDefined()
    expect(draft).toBeDefined()
    expect(published ? app.textOf(published) : '').toContain('Spec published')
    expect(draft ? app.textOf(draft) : '').not.toContain('Spec published')
    app.unmount()
  })
  test('a failed run leads while the ticket is in progress, and not once its fix waits for a person', async () => {
    const jobs = [job('RUN', { state: 'FAILED', resultPrUrl: null })]
    const keys = ['fleet.ticket-job.read', 'fleet.job.read', 'thread.create']
    const working = mountTicketPage({ keys, jobs, status: 'IN_PROGRESS' })
    await settle()
    expect(actionText(working.app)).toBe('Inspect run')
    working.app.unmount()
    for (const status of ['VERIFY_FIX', 'CLOSED']) {
      const { app } = mountTicketPage({ keys, jobs, status })
      await settle()
      expect(byId(app, 'ticket-primary-action')).toBeUndefined()
      app.unmount()
    }
  })
})
