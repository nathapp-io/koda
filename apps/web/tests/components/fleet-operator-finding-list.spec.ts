import { describe, expect, it } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { AttentionItem } from '~/lib/fleet-dashboard-types'
import type { OperatorFinding } from '~/lib/fleet-operator-types'

/**
 * US-006 — the operator's FindingList: one row per finding with the words of `attentionMessage`, the
 * subject as a link where `attentionLink` gives one, and the ages measured from the finding's own
 * times (never the browser's clock).
 */
const list = webFile('components', 'fleet', 'operator', 'FindingList.vue')

const NOW = new Date('2026-10-05T12:00:10.000Z')

const mount = (props: Record<string, unknown>) => mountSfc(list, {
  props,
  components: uiStubs,
  globals: { useI18n: () => enI18n() },
})
const byId = (app: ReturnType<typeof mountSfc>, id: string) => app.find(`[data-testid="${id}"]`)

const runnerItem: AttentionItem = {
  key: 'runner_unhealthy:r1', kind: 'runner_unhealthy', severity: 'error', subjectType: 'runner', subjectId: 'r1',
  subjectName: 'wk-mac', projectSlug: null, since: null, conditions: [{ type: 'offline', jobsHeld: 0 }],
}

const runnerFinding: OperatorFinding = {
  id: 'f-runner', checkId: 'runner_unhealthy', severity: 'error',
  openedAt: '2026-10-05T11:48:10.000Z', lastSeenAt: '2026-10-05T11:59:10.000Z',
  closedAt: null, closeReason: null, item: runnerItem,
}

const silentItem = (over: Partial<AttentionItem> = {}): AttentionItem => ({
  key: 'job_silent:j1', kind: 'job_silent', severity: 'error', subjectType: 'job', subjectId: 'j1',
  subjectName: 'subtract', projectSlug: 'koda', since: null, stage: 'running', silentSec: 600, runnerName: 'wk-mac', ...over,
})

describe('FleetOperatorFindingList (US-006)', () => {
  it('renders an open finding with severity, words, link, slug and opening time', () => {
    const projectItem: AttentionItem = {
      key: 'job_unplaceable:j2', kind: 'job_unplaceable', severity: 'warning', subjectType: 'job', subjectId: 'j2',
      subjectName: 'billing-export', projectSlug: 'ops', since: '2026-10-05T11:58:00.000Z',
      verdict: 'no_fit', reasons: [{ runnerName: 'wk-mac', reason: 'labels' }], reasonsTotal: 3,
    }
    const projectFinding: OperatorFinding = {
      id: 'f-project', checkId: 'job_unplaceable', severity: 'warning',
      openedAt: '2026-10-05T11:58:00.000Z', lastSeenAt: '2026-10-05T11:59:50.000Z',
      closedAt: null, closeReason: null, item: projectItem,
    }
    const app = mount({ findings: [runnerFinding, projectFinding], state: 'open', now: NOW })
    const rows = byId(app, 'fleet-operator-finding')
    expect(rows).toHaveLength(2)

    const runner = app.textOf(rows[0])
    expect(runner).toContain('Error')
    expect(runner).toContain('wk-mac')
    expect(runner).toContain('Offline')
    expect(runner).toContain('opened 12m ago')
    expect(byId(app, 'fleet-operator-finding-link')[0].props.to).toBe('/admin/fleet/runners')
    expect(app.textOf(byId(app, 'fleet-operator-finding-link')[0])).toBe('wk-mac')

    const project = app.textOf(rows[1])
    expect(project).toContain('Warning')
    expect(project).toContain('billing-export')
    expect(project).toContain('ops')
    expect(project).toContain('No runner fits right now')
    expect(project).toContain('and 2 more')
    expect(byId(app, 'fleet-operator-finding-link')[1].props.to).toBe('/ops/fleet/jobs/j2')
  })

  it('AC-4: a closed job_silent finding counts its silent time up to closedAt, not to now', () => {
    // silentSec counts at lastSeenAt; closedAt is 3m later, and NOW is 6m after closedAt.
    const finding: OperatorFinding = {
      id: 'f-closed-silent', checkId: 'job_silent', severity: 'error',
      openedAt: '2026-10-05T11:40:00.000Z', lastSeenAt: '2026-10-05T11:54:00.000Z',
      closedAt: '2026-10-05T11:57:00.000Z', closeReason: 'cleared',
      item: silentItem(),
    }
    const app = mount({ findings: [finding], state: 'closed', now: NOW })
    // 600 s + 180 s = 780 s -> 13m; measured to NOW instead it would be 16m.
    expect(app.textOf(byId(app, 'fleet-operator-finding-summary')[0])).toBe('No heartbeat for 13m on wk-mac')
    const row = app.textOf(byId(app, 'fleet-operator-finding')[0])
    expect(row).toContain('Condition over')
    expect(row).toContain('closed 3m ago')
  })

  it('shows the close reason label for a check switched off, and an unknown reason humanized', () => {
    const off: OperatorFinding = {
      ...runnerFinding, id: 'f-off', closedAt: '2026-10-05T11:59:00.000Z', closeReason: 'check_off',
    }
    const unknown: OperatorFinding = {
      ...runnerFinding, id: 'f-unknown', closedAt: '2026-10-05T11:59:00.000Z', closeReason: 'superseded_by_api',
    }
    const app = mount({ findings: [off, unknown], state: 'closed', now: NOW })
    const reasons = byId(app, 'fleet-operator-finding-close-reason').map((n) => app.textOf(n))
    expect(reasons).toEqual(['Check switched off', 'Superseded by api'])
  })

  it('AC-8: says which list is empty', () => {
    const open = mount({ findings: [], state: 'open', now: NOW })
    expect(open.textOf(byId(open, 'fleet-operator-findings-empty')[0])).toBe('No open findings.')
    expect(byId(open, 'fleet-operator-finding')).toHaveLength(0)

    const closed = mount({ findings: [], state: 'closed', now: NOW })
    expect(closed.textOf(byId(closed, 'fleet-operator-findings-empty')[0])).toBe('No closed findings.')
  })

  it('keeps the paging controls on an empty page, so a later page can still be left', () => {
    const app = mount({ findings: [], state: 'open', now: NOW, hasPrev: true, hasNext: false })
    expect(app.textOf(byId(app, 'fleet-operator-findings-empty')[0])).toBe('No open findings.')
    expect(byId(app, 'fleet-operator-findings-newer')[0].props.disabled).toBe(false)
    expect(byId(app, 'fleet-operator-findings-older')[0].props.disabled).toBe(true)
    ;(byId(app, 'fleet-operator-findings-newer')[0].props.onClick as () => void)()
    expect(app.emitted('newer')).toHaveLength(1)
  })

  it('AC-9: the paging buttons emit and disable when there is no page that way', () => {
    const app = mount({ findings: [runnerFinding], state: 'open', now: NOW, hasPrev: false, hasNext: true })
    expect(byId(app, 'fleet-operator-findings-newer')[0].props.disabled).toBe(true)
    expect(byId(app, 'fleet-operator-findings-older')[0].props.disabled).toBe(false)
    ;(byId(app, 'fleet-operator-findings-older')[0].props.onClick as () => void)()
    expect(app.emitted('older')).toHaveLength(1)
    expect(app.emitted('newer')).toHaveLength(0)

    const first = mount({ findings: [runnerFinding], state: 'open', now: NOW, hasPrev: true, hasNext: false })
    expect(byId(first, 'fleet-operator-findings-newer')[0].props.disabled).toBe(false)
    expect(byId(first, 'fleet-operator-findings-older')[0].props.disabled).toBe(true)
  })
})
