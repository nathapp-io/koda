import { describe, test, expect, jest } from '@jest/globals'
import * as Vue from 'vue'
import { ref, computed } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import type { HomeNeedsYou } from '../../lib/home-types'
import { missionStateDotClass } from '../../lib/fleet-missions'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'

const needsYou = webFile('components', 'home', 'HomeNeedsYou.vue')

const NOW = new Date('2026-10-06T12:00:00Z')

const fixture = (over: Partial<HomeNeedsYou> = {}): HomeNeedsYou => ({
  tickets: [{
    id: 't1', projectId: 'p1', projectSlug: 'acme', ref: 'ACME-1', title: 'Fix the thing',
    type: 'BUG', status: 'IN_PROGRESS', priority: 'HIGH', updatedAt: '2026-10-06T10:00:00Z',
  }],
  ticketsTotal: 1,
  approvals: [{
    id: 'a1', permissionKey: 'fleet.job.shell.escalate', type: 'nax_bash_escalate', projectId: 'p1',
    projectSlug: 'acme', jobId: 'j1', requestedAt: '2026-10-06T11:00:00Z', expiresAt: null,
  }],
  approvalsTotal: 1,
  jobs: [{
    id: 'j1', projectId: 'p1', projectSlug: 'acme', feature: 'feat-a', threadTitle: null, command: 'RUN', state: 'FAILED',
    stateReason: null, pendingApprovals: 0, costSpentUsd: '1.5', resultPrUrl: null,
    queuedAt: '2026-10-06T09:00:00Z', finishedAt: '2026-10-06T10:30:00Z', reason: 'failed', canDismiss: false,
  }],
  jobsTotal: 1,
  ...over,
})

const missionRow = (over: Partial<NonNullable<HomeNeedsYou['missions']>[number]> = {}) => ({
  id: 'm1', projectSlug: 'acme', name: 'Build the feature', state: 'RUNNING', reason: null, detail: null, openItems: 0,
  ...over,
})

/** One approval row of the home card, as `GET /home` sends it. */
const approvalRow = (over: Partial<HomeNeedsYou['approvals'][number]> = {}): HomeNeedsYou['approvals'][number] => ({
  id: 'r1', permissionKey: 'label.create', type: null, projectId: null, projectSlug: null, jobId: null,
  requestedAt: '2026-10-06T11:00:00Z', expiresAt: null,
  ...over,
})

function mount(data: HomeNeedsYou, globals: Record<string, unknown> = {}) {
  return mountSfc(needsYou, {
    components: {
      ...uiStubs,
      // No MissionChip stub: the card must render the real component through its own import, as
      // Nuxt's auto-import does not register nested `components/fleet/missions/*` under this name.
      FleetJobStateBadge: {
        name: 'StubFleetJobStateBadge',
        props: ['state'],
        setup(props: { state?: string }) {
          return () => Vue.h('x-stub-stub', { 'data-stub': 'job-state-badge' }, props.state ?? '')
        },
      },
    },
    props: { needsYou: data, now: NOW },
    globals: {
      ref, computed, useI18n: () => enI18n(),
      useHeldRequests: () => ({ held: () => null, hold: jest.fn(), release: jest.fn() }),
      useApprovalInbox: () => ({ get: jest.fn(async () => null) }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useApi: () => ({ $api: { get: jest.fn(async () => null) } }),
      useFleetJobs: () => ({ dismiss: async () => ({}) }),
      ...globals,
    },
  })
}

describe('HomeNeedsYou', () => {
  test("AC-7: shows the THREAD title instead of its feature id", () => {
    const app = mount(fixture({ jobs: [{ ...fixture().jobs[0], command: 'THREAD', feature: 'thread-abc', threadTitle: 'Fix login' }] }))
    expect(app.text()).toContain('Fix login')
    expect(app.text()).not.toContain('thread-abc')
    app.unmount()
  })

  test("AC-8: keeps the feature name on a RUN job", () => {
    const app = mount(fixture({ jobs: [{ ...fixture().jobs[0], feature: 'add-auth' }] }))
    expect(app.text()).toContain('add-auth')
    app.unmount()
  })
  test('renders the three lists with exact totals and deep links into the owning project', () => {
    const app = mount(fixture())
    const links = app.find('[data-stub="nuxt-link"]').map((n) => String(n.props.to))
    expect(links).toContain('/acme/tickets/ACME-1')
    expect(links).toContain('/acme/approvals?id=a1')
    expect(links).toContain('/acme/fleet/jobs/j1')
    const text = app.text()
    expect(text).toContain('My tickets')
    expect(text).toContain('Fix the thing')
    expect(text).toContain('In progress')
    expect(text).toContain('High')
    expect(text).toContain('Shell command')
    expect(text).toContain('$1.50')
    app.unmount()
  })

  test('an unscoped approval points at the global engine inbox', () => {
    const app = mount(fixture({
      approvals: [approvalRow({ id: 'a2', permissionKey: 'fleet.budget.override', type: 'budget_override_required' })],
    }))
    const links = app.find('[data-stub="nuxt-link"]').map((n) => String(n.props.to))
    expect(links).toContain('/approvals?id=a2')
    expect(app.text()).toContain('Budget override')
    app.unmount()
  })

  // P3b US-005 AC-11: a project's request opens that project's engine inbox on the row.
  test('a project approval links into the project engine inbox with the request id', () => {
    const app = mount(fixture({ approvals: [approvalRow({ projectId: 'p9', projectSlug: 'sandbox' })] }))
    const links = app.find('[data-stub="nuxt-link"]').map((n) => String(n.props.to))
    expect(links).toContain('/sandbox/approvals?id=r1')
    app.unmount()
  })

  // P3b US-005 AC-12: a request with no project opens the global engine inbox.
  test('a request without a project links into the global engine inbox with the request id', () => {
    const app = mount(fixture({ approvals: [approvalRow()] }))
    const links = app.find('[data-stub="nuxt-link"]').map((n) => String(n.props.to))
    expect(links).toContain('/approvals?id=r1')
    app.unmount()
  })

  // P3b US-005 AC-13: a request with no fleet type is labelled by its permission key.
  test('a row with no fleet type shows its permission key when the locale has no label for it', () => {
    const app = mount(
      fixture({ approvals: [approvalRow()] }),
      { useI18n: () => ({ t: enI18n().t, te: () => false }) },
    )
    expect(app.text()).toContain('Label create')
    app.unmount()
  })

  // P3b US-005 AC-15: the fleet type labels survive the new key fallback.
  test('a fleet-typed row keeps its fleet type label', () => {
    const app = mount(fixture({
      approvals: [approvalRow({ permissionKey: 'fleet.job.shell.escalate', type: 'nax_bash_escalate', projectId: 'p1', projectSlug: 'acme' })],
    }))
    expect(app.text()).toContain('Shell command')
    expect(app.text()).not.toContain('fleet.job.shell.escalate')
    app.unmount()
  })

  test('a blocked job carries the needs-approval chip with its pending count', () => {
    const app = mount(fixture({
      jobs: [{
        id: 'j2', projectId: 'p1', projectSlug: 'acme', feature: 'feat-b', threadTitle: null, command: 'RUN', state: 'QUEUED',
        stateReason: null, pendingApprovals: 2, costSpentUsd: '0', resultPrUrl: null,
        queuedAt: '2026-10-06T08:00:00Z', finishedAt: null, reason: 'blocked',
      }],
    }))
    expect(app.text()).toContain('Needs approval (2)')
    expect(app.text()).not.toContain('$')
    app.unmount()
  })

  test('AC-1–AC-5/7: dismiss is accessible, outside the row link, calls the scoped job and emits on success', async () => {
    const dismiss = jest.fn(async () => ({ id: 'j1' }))
    const app = mount(fixture({ jobs: [{ ...fixture().jobs[0], canDismiss: true }] }), {
      useFleetJobs: (slug: string) => ({ dismiss: (id: string) => { expect(slug).toBe('acme'); return dismiss(id) } }),
      useHeldRequests: () => ({ held: () => null, hold: jest.fn(), release: jest.fn() }),
      useApprovalInbox: () => ({ get: jest.fn() }),
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
    })
    const button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Dismiss'))
    expect(button).toBeDefined()
    expect(String(button?.props['aria-label'] ?? (button ? app.textOf(button) : ''))).toContain('feat-a')
    expect(button?.parent?.tag).not.toBe('nuxt-link')
    ;(button?.props.onClick as (() => void) | undefined)?.()
    await new Promise(resolve => setImmediate(resolve))
    expect(dismiss).toHaveBeenCalledWith('j1')
    expect(app.emitted('dismissed')).toHaveLength(1)
    app.unmount()
  })

  test('AC-9–AC-11: pending approval holds the row disabled and does not emit dismissed', async () => {
    const held = new Map<string, { requestId: string; fingerprint: string }>()
    const app = mount(fixture({ jobs: [{ ...fixture().jobs[0], canDismiss: true }] }), {
      useFleetJobs: () => ({ dismiss: async () => ({ id: 'req-1', permissionKey: 'fleet.job.dismiss', status: 'pending' }) }),
      useHeldRequests: () => ({ held: (key: string) => held.get(key) ?? null, hold: (key: string, value: { requestId: string; fingerprint: string }) => held.set(key, value), release: (key: string) => held.delete(key) }),
      useApprovalInbox: () => ({ get: async () => ({ id: 'req-1', status: 'pending' }) }),
    })
    const button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Dismiss'))
    ;(button?.props.onClick as (() => void) | undefined)?.()
    await new Promise(resolve => setImmediate(resolve))
    await Vue.nextTick()
    expect(button?.props.disabled).toBe(true)
    expect(app.text()).toContain('Dismissal request req-1 is waiting for approval.')
    expect(app.emitted('dismissed')).toHaveLength(0)
    app.unmount()
  })

  test('AC-12/14: rejected held requests release on mount and on a later rows change', async () => {
    const request = ref<{ requestId: string; fingerprint: string } | null>({ requestId: 'req-old', fingerprint: '{}' })
    const held = { held: () => request.value, hold: jest.fn(), release: () => { request.value = null } }
    let lookup: Promise<{ id: string; status: string }> = Promise.resolve({ id: 'req-old', status: 'pending' })
    const get = jest.fn(() => lookup)
    const data = fixture({ jobs: [{ ...fixture().jobs[0], canDismiss: true }] })
    const app = mount(data, {
      useFleetJobs: () => ({ dismiss: async () => ({}) }),
      useHeldRequests: () => held,
      useApprovalInbox: () => ({ get }),
    })
    await new Promise(resolve => setImmediate(resolve))
    await Vue.nextTick()
    let button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Dismiss'))
    expect(button?.props.disabled).toBe(true)
    expect(get).toHaveBeenCalledTimes(1)

    let resolveRejected!: (value: { id: string; status: string }) => void
    lookup = new Promise(resolve => { resolveRejected = resolve })
    app.setProps({ needsYou: fixture({ jobs: [{ ...fixture().jobs[0], canDismiss: true, feature: 'new-feature' }] }) })
    await Vue.nextTick()
    expect(get).toHaveBeenCalledTimes(2)
    button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Dismiss'))
    expect(button?.props.disabled).toBe(true)
    resolveRejected({ id: 'req-old', status: 'rejected' })
    await new Promise(resolve => setImmediate(resolve))
    await Vue.nextTick()
    button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Dismiss'))
    expect(button?.props.disabled).toBe(false)
    app.unmount()
  })

  test('AC-13: a refused dismiss displays the extracted API error', async () => {
    const app = mount(fixture({ jobs: [{ ...fixture().jobs[0], canDismiss: true }] }), {
      useFleetJobs: () => ({ dismiss: async () => { throw new Error('Permission denied') } }),
    })
    const button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Dismiss'))
    ;(button?.props.onClick as (() => void) | undefined)?.()
    await new Promise(resolve => setImmediate(resolve))
    await Vue.nextTick()
    expect(app.text()).toContain('Permission denied')
    app.unmount()
  })

  test('AC-2: does not offer dismissal when the home row cannot dismiss', () => {
    const app = mount(fixture())
    expect(app.find('button').some(node => app.textOf(node).includes('Dismiss'))).toBe(false)
    app.unmount()
  })

  test('AC-1: mission name links to its project mission page', () => {
    const app = mount(fixture({ tickets: [], ticketsTotal: 0, approvals: [], approvalsTotal: 0, jobs: [], jobsTotal: 0, missions: [missionRow()], missionsTotal: 1 }))
    const link = app.find('[data-stub="nuxt-link"]').find(node => app.textOf(node).includes('Build the feature'))
    expect(link?.props.to).toBe('/acme/missions/m1')
    app.unmount()
  })

  test('AC-2: displays the translated mission reason', () => {
    const app = mount(fixture({ missions: [missionRow({ reason: 'budget' })], missionsTotal: 1 }))
    expect(app.text()).toContain('Budget limit reached')
    app.unmount()
  })

  test('AC-3: humanizes a mission reason with no translation', () => {
    const app = mount(fixture({ missions: [missionRow({ reason: 'future_reason' })], missionsTotal: 1 }), {
      useI18n: () => ({ ...enI18n(), te: (key: string) => key !== 'fleet.missions.stopReason.future_reason' }),
    })
    expect(app.text()).toContain('Future reason')
    app.unmount()
  })

  test('AC-4: displays detail when a mission has no reason', () => {
    const app = mount(fixture({ missions: [missionRow({ detail: 'Waiting for a repository rule' })], missionsTotal: 1 }))
    expect(app.text()).toContain('Waiting for a repository rule')
    app.unmount()
  })

  test('AC-5: reason and positive open-item count appear together, zero is omitted', () => {
    const app = mount(fixture({ missions: [missionRow({ reason: 'budget', openItems: 2 }), missionRow({ id: 'm2', openItems: 0 })], missionsTotal: 2 }))
    expect(app.text()).toContain('Budget limit reached')
    expect(app.text()).toContain('Open items: 2')
    expect(app.text()).not.toContain('Open items: 0')
    app.unmount()
  })

  test('AC-6: total is shown beside title when larger than returned rows', () => {
    const app = mount(fixture({ missions: [missionRow()], missionsTotal: 9 }))
    expect(app.text()).toContain('Missions')
    expect(app.text()).toContain('9')
    app.unmount()
  })

  test('AC-7: missions alone count as needing attention', () => {
    const app = mount(fixture({ tickets: [], ticketsTotal: 0, approvals: [], approvalsTotal: 0, jobs: [], jobsTotal: 0, missions: [missionRow()], missionsTotal: 1 }))
    expect(app.text()).not.toContain('Nothing needs you right now')
    expect(app.text()).toContain('Build the feature')
    app.unmount()
  })

  test('AC-8: old API data without mission fields shows the empty missions card', () => {
    const app = mount(fixture())
    expect(app.text()).toContain('No missions need your attention')
    expect(app.text()).toContain('Attention jobs')
    app.unmount()
  })

  test('AC-9: English and Chinese mission card translations exist', () => {
    // Locale parity is verified against the bundle keys rather than translated wording.
    for (const locale of [enLocale, zhLocale]) {
      expect(locale.home.missions.title).toBeTruthy()
      expect(locale.home.missions.empty).toBeTruthy()
      expect(locale.home.missions.openItems).toBeTruthy()
    }
  })

  test('AC-10: paused row shows project and the resolved MissionChip state label and dot class', () => {
    const app = mount(fixture({ missions: [missionRow({ state: 'PAUSED' })], missionsTotal: 1 }))
    expect(app.text()).toContain('acme')
    // The chip resolves to the component the card imports: its label and its dot share one element.
    const chips = app.find('span').filter(node => app.textOf(node) === 'Paused')
    expect(chips).toHaveLength(1)
    const dot = chips[0].children.find(node => node.tag === 'span')
    expect(String(dot?.props.class ?? '')).toContain(missionStateDotClass('PAUSED'))
    app.unmount()
  })

  // An unwrapped row gave the name no width at all on a phone: the chip and the texts beside it do not shrink.
  test('a mission row wraps, and its name asks for its own width before the rest of the row', () => {
    const app = mount(fixture({ missions: [missionRow({ state: 'PAUSED', reason: 'waiting_for_answers', openItems: 1 })], missionsTotal: 1 }))
    const link = app.find('[data-stub="nuxt-link"]').find(node => node.props.to === '/acme/missions/m1')
    expect(String(link?.props.class ?? '').split(' ')).toContain('flex-wrap')
    const name = app.find('span').find(node => app.textOf(node) === 'Build the feature')
    const classes = String(name?.props.class ?? '').split(' ')
    expect(classes).toContain('flex-auto')
    expect(classes).not.toContain('flex-1')
    expect(app.text()).toContain('Open items: 1')
    app.unmount()
  })

  test('AC-11: cards use two columns at large widths', () => {
    const app = mount(fixture())
    const grid = app.find('div').find(node => String(node.props.class ?? '').includes('grid-cols-'))
    expect(String(grid?.props.class ?? '')).toContain('lg:grid-cols-2')
    expect(String(grid?.props.class ?? '')).not.toContain('lg:grid-cols-3')
    app.unmount()
  })

  test('everything empty reads as one quiet line, not three empty cards', () => {
    const app = mount(fixture({
      tickets: [], ticketsTotal: 0, approvals: [], approvalsTotal: 0, jobs: [], jobsTotal: 0,
    }))
    expect(app.text()).toContain('Nothing needs you right now')
    expect(app.find('nuxt-link')).toEqual([])
    app.unmount()
  })
})
