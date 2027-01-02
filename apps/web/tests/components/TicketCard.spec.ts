import { describe, expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { TicketWork } from '../../lib/ticket-board'

const work = (over: Partial<TicketWork>): TicketWork => ({ kind: 'running', step: null, count: null, at: '2027-01-02T11:00:00Z', jobId: null, flowId: null, ...over })

function mountCard(ticket: Record<string, unknown> = {}) {
  return mountSfc(webFile('components', 'TicketCard.vue'), {
    props: {
      projectSlug: 'web', now: new Date('2027-01-02T12:00:00Z'),
      ticket: { id: 't1', ref: 'APP-1', title: 'Login fails', type: 'BUG', priority: 'HIGH', status: 'IN_PROGRESS', ...ticket },
    },
    globals: { useI18n: () => enI18n() },
    components: {
      ...uiStubs,
      Card: { template: '<div><slot /></div>' }, CardContent: { template: '<div><slot /></div>' },
      Avatar: { template: '<div data-stub="avatar"><slot /></div>' }, AvatarFallback: { template: '<div><slot /></div>' },
      FleetAge: { props: ['iso'], template: '<time>{{ iso }}</time>' },
      NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
      TicketActionPanel: { props: ['only'], emits: ['transition'], template: '<button data-testid="panel" @click="$emit(\'transition\')">{{ only.join(",") }}</button>' },
    },
  })
}
type App = ReturnType<typeof mountCard>
const panel = (app: App) => { const node = app.one('[data-testid="panel"]'); return node ? app.textOf(node) : null }
const link = (app: App) => app.one('[data-testid="ticket-card-work-link"]')

describe('ticket card', () => {
  test('shows the ref, priority, type and title, and the title opens the ticket', () => {
    const app = mountCard()
    for (const text of ['APP-1', 'High', 'Bug', 'Login fails']) expect(app.text()).toContain(text)
    const open = app.one('[data-testid="ticket-card-open"]')
    expect(open && app.textOf(open)).toBe('Login fails')
    ;(open?.props.onClick as () => void)()
    expect(app.emitted('open')).toHaveLength(1)
    app.unmount()
  })

  test('the card itself is not a button, so its buttons are not nested in one', () => {
    const app = mountCard()
    expect(app.one('[data-testid="ticket-card"]')?.props.role).toBeUndefined()
    app.unmount()
  })

  test('a confirmed report and a rejected ticket are marked, a new one is not', () => {
    for (const [status, mark] of [['VERIFIED', 'Confirmed'], ['REJECTED', 'Rejected']] as const) {
      const app = mountCard({ status })
      expect(app.text()).toContain(mark)
      app.unmount()
    }
    const app = mountCard({ status: 'CREATED' })
    expect(app.text()).not.toContain('New')
    app.unmount()
  })

  test('the avatar names its person', () => {
    const app = mountCard({ assignee: { kind: 'user', id: 'u1', name: 'Ada Lovelace' } })
    expect(app.one('[data-stub="avatar"]')?.props.title).toBe('Ada Lovelace')
    expect(app.text()).toContain('AL')
    expect(app.find('span').filter(node => node.props.class === 'sr-only').some(node => app.textOf(node) === 'Ada Lovelace')).toBe(true)
    app.unmount()
    const nobody = mountCard()
    expect(nobody.one('[data-stub="avatar"]')).toBeUndefined()
    nobody.unmount()
  })

  test('shows the linked issue number', () => {
    const app = mountCard({ externalVcsUrl: 'https://github.com/acme/app/issues/42' })
    expect(app.text()).toContain('#42')
    app.unmount()
  })

  test.each([['closed', 'PR closed', 'bg-muted-foreground'], ['merged', 'PR merged', 'bg-status-done']])('US-007: a %s pull request has its own words and dot', (prState, words, dotClass) => {
    const app = mountCard({ links: [{ id: 'l1', url: 'https://github.com/acme/app/pull/1', provider: 'github', externalRef: '1', prState }] })
    expect(app.text()).toContain(words)
    const dot = app.find('span').find(span => String(span.props.class).includes('w-2 h-2 rounded-full'))
    expect(String(dot?.props.class)).toContain(dotClass)
    app.unmount()
  })
})

describe('what the work on a card says and offers', () => {
  test('running work names its step and offers no move', () => {
    const app = mountCard({ work: work({ step: 'RUN', flowId: 'f1' }), allowedActions: ['fix', 'stop'] })
    expect(app.text()).toContain('Implementing')
    expect(app.text()).toContain('2027-01-02T11:00:00Z')
    expect(panel(app)).toBeNull()
    app.unmount()
  })

  test('questions lead to the flow that asks them', () => {
    const app = mountCard({ work: work({ kind: 'questions', count: 2, flowId: 'f1', jobId: 'j1' }) })
    expect(app.text()).toContain('Questions to answer: 2')
    expect(app.text()).toContain('Answer')
    expect(link(app)?.props.href).toBe('/web/flows/f1')
    expect(link(app)?.props['aria-describedby']).toBe(app.one('[data-testid="ticket-card-open"]')?.props.id)
    app.unmount()
  })

  test('failed work leads to its run, and can be stopped by who may', () => {
    const may = mountCard({ work: work({ kind: 'failed', jobId: 'j1' }), allowedActions: ['fix', 'stop'] })
    expect(link(may)?.props.href).toBe('/web/fleet/jobs/j1')
    expect(panel(may)).toBe('stop')
    ;(may.one('[data-testid="panel"]')?.props.onClick as () => void)()
    expect(may.emitted('changed')).toHaveLength(1)
    may.unmount()
    const mayNot = mountCard({ work: work({ kind: 'failed', jobId: 'j1' }), allowedActions: [] })
    expect(panel(mayNot)).toBeNull()
    mayNot.unmount()
  })

  test('a pull request that is ready leads to the forge', () => {
    const links = (url: string) => [{ id: 'l1', url, provider: 'github', externalRef: '1', prState: 'open' }]
    const app = mountCard({ work: work({ kind: 'merge', flowId: 'f1' }), allowedActions: ['stop'], links: links('https://github.com/acme/app/pull/1') })
    expect(app.text()).toContain('Ready to merge')
    expect(app.one('[data-testid="ticket-card-pr-link"]')?.props).toMatchObject({ href: 'https://github.com/acme/app/pull/1', rel: 'noopener noreferrer' })
    expect(link(app)).toBeUndefined()
    expect(panel(app)).toBeNull()
    app.unmount()
    const odd = mountCard({ work: work({ kind: 'merge', flowId: 'f1' }), links: links('javascript:alert(1)') })
    expect(odd.one('[data-testid="ticket-card-pr-link"]')).toBeUndefined()
    expect(link(odd)?.props.href).toBe('/web/flows/f1')
    odd.unmount()
  })

  test('a fix to check offers the decision only, whatever the work before it did', () => {
    const app = mountCard({ status: 'VERIFY_FIX', work: work({ kind: 'failed', jobId: 'j1' }), allowedActions: ['verify-fix', 'close'] })
    expect(panel(app)).toBe('verify-fix-approve,verify-fix-fail')
    expect(app.one('[data-testid="ticket-card-work"]')).toBeUndefined()
    expect(link(app)).toBeUndefined()
    app.unmount()
  })

  test('a reader who may not decide gets no buttons', () => {
    const app = mountCard({ status: 'VERIFY_FIX', allowedActions: [] })
    expect(panel(app)).toBeNull()
    app.unmount()
  })
})
