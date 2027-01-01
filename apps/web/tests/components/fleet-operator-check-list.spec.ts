import { describe, expect, it } from '@jest/globals'
// eslint-disable-next-line @typescript-eslint/no-require-imports
import en from '../../i18n/locales/en.json'
// eslint-disable-next-line @typescript-eslint/no-require-imports
import zh from '../../i18n/locales/zh.json'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { ATTENTION_KINDS } from '~/lib/fleet-dashboard-types'
import type { OperatorCheck } from '~/lib/fleet-operator-types'

/**
 * US-007 — the operator's CheckList: one row per check with its name, the sentence on what it looks
 * at, its number of open findings, its last run and a switch. The copy of a check this web does not
 * know degrades to `humanizeCode(id)` instead of breaking the row.
 */
const list = webFile('components', 'fleet', 'operator', 'CheckList.vue')

const NOW = new Date('2026-10-05T12:00:10.000Z')

const check = (id: string, over: Partial<OperatorCheck> = {}): OperatorCheck => ({
  id, enabled: true, lastRunAt: '2026-10-05T11:59:50.000Z', lastOutcome: 'ok', openFindings: 0, ...over,
})

const mount = (props: Record<string, unknown>) => mountSfc(list, {
  props,
  components: uiStubs,
  globals: { useI18n: () => enI18n() },
})
const byId = (app: ReturnType<typeof mountSfc>, id: string) => app.find(`[data-testid="${id}"]`)

type Tree = Record<string, unknown>
const at = (tree: Tree, key: string): unknown =>
  key.split('.').reduce<unknown>((node, part) => (node as Tree | undefined)?.[part], tree)

describe('FleetOperatorCheckList (US-007)', () => {
  it('AC-1: shows a check name, its open findings, and its last outcome with its age, after the off text when it is off', () => {
    const app = mount({
      checks: [
        check('runner_unhealthy', { openFindings: 1 }),
        check('ci_sync_failed', { enabled: false, lastRunAt: '2026-10-02T12:00:10.000Z', lastOutcome: 'failed' }),
      ],
      now: NOW,
    })
    const rows = byId(app, 'fleet-operator-check')
    expect(rows).toHaveLength(2)

    const on = app.textOf(rows[0])
    expect(on).toContain('Runner health')
    expect(on).toContain('Runners that are offline or miss something they need.')
    expect(on).toContain('Open findings: 1')
    expect(on).toContain('Ran 20s ago.')
    expect(on).not.toContain('Switched off.')

    const off = app.textOf(rows[1])
    expect(off).toContain('CI secret copies')
    expect(off).toContain('Open findings: 0')
    expect(off).toContain('Switched off.')
    expect(off).toContain('The last run failed, 3d ago.')
    // That the check is off is said before how its last run ended.
    expect(off.indexOf('Switched off.')).toBeLessThan(off.indexOf('The last run failed, 3d ago.'))
    app.unmount()
  })

  it('AC-1: the three known outcomes each read with their age', () => {
    const app = mount({
      checks: [
        check('job_silent', { lastOutcome: 'ok' }),
        check('job_waiting_approval', { lastOutcome: 'partial' }),
        check('job_unplaceable', { lastOutcome: 'failed' }),
        check('job_long'),
      ],
      now: NOW,
    })
    const rows = byId(app, 'fleet-operator-check').map((row) => app.textOf(row))
    expect(rows[0]).toContain('Ran 20s ago.')
    expect(rows[1]).toContain('Ran 20s ago. Not every item could be checked.')
    expect(rows[2]).toContain('The last run failed, 20s ago.')
    expect(rows[3]).toContain('Long jobs')
    expect(rows[3]).toContain('Jobs that have run longer than the configured limit.')
    app.unmount()
  })

  it('AC-2: a check that never ran shows the neverRan text', () => {
    const app = mount({
      checks: [check('secret_store_unavailable', { lastRunAt: null, lastOutcome: null })],
      now: NOW,
    })
    const row = byId(app, 'fleet-operator-check-last-run')[0]
    expect(app.textOf(row)).toBe('Never ran.')
    app.unmount()
  })

  it('AC-2: a check that is off and never ran shows both texts', () => {
    const app = mount({
      checks: [check('secret_store_unavailable', { enabled: false, lastRunAt: null, lastOutcome: null })],
      now: NOW,
    })
    expect(app.textOf(byId(app, 'fleet-operator-check-last-run')[0])).toBe('Switched off. Never ran.')
    app.unmount()
  })

  it('AC-3: a check id with no text shows humanizeCode of that id', () => {
    const app = mount({ checks: [check('mystery_watch')], now: NOW })
    expect(app.textOf(byId(app, 'fleet-operator-check-name')[0])).toBe('Mystery watch')
    // The description has no humanized duplicate: the id is said once.
    expect(byId(app, 'fleet-operator-check-description')).toHaveLength(0)
    app.unmount()
  })

  it('AC-4: both locale files have a name and a description for each attention kind', () => {
    for (const [locale, tree] of [['en', en as Tree], ['zh', zh as Tree]] as const) {
      for (const kind of ATTENTION_KINDS) {
        const name = at(tree, `fleet.operator.checks.${kind}.name`)
        const description = at(tree, `fleet.operator.checks.${kind}.description`)
        expect([locale, kind, typeof name === 'string' && name.trim().length > 0]).toEqual([locale, kind, true])
        expect([locale, kind, typeof description === 'string' && description.trim().length > 0]).toEqual([locale, kind, true])
      }
    }
  })

  it('AC-8: both release-watch checks have a name and sentence in both locales', () => {
    for (const [locale, tree] of [['en', en as Tree], ['zh', zh as Tree]] as const) {
      for (const kind of ['work_unreleased', 'release_undeployed']) {
        const name = at(tree, `fleet.operator.checks.${kind}.name`)
        const description = at(tree, `fleet.operator.checks.${kind}.description`)
        expect([locale, kind, typeof name === 'string' && name.trim().length > 0]).toEqual([locale, kind, true])
        expect([locale, kind, typeof description === 'string' && description.trim().length > 0]).toEqual([locale, kind, true])
      }
    }
  })

  it('US-013 AC-12: the CI time-limit check is shown with its name and its sentence', () => {
    const app = mount({ checks: [check('ci_timed_out', { openFindings: 2 })], now: NOW })
    expect(app.textOf(byId(app, 'fleet-operator-check-name')[0])).toBe('CI time limits')
    expect(app.textOf(byId(app, 'fleet-operator-check-description')[0]))
      .toBe('CI runs of pull requests that hit a time limit, in repositories where CI rerun is on.')
    app.unmount()
  })

  it('disables every switch when the viewer may not switch a check', () => {
    const app = mount({ checks: [check('job_silent'), check('runner_unhealthy')], now: NOW, disabled: true })
    const switches = byId(app, 'fleet-operator-check-switch')
    expect(switches).toHaveLength(2)
    expect(switches.map((node) => node.props.disabled)).toEqual([true, true])
    app.unmount()
  })

  it('emits toggle with the check id, its name and the value the switch asked for', () => {
    const app = mount({ checks: [check('runner_unhealthy'), check('job_silent')], now: NOW })
    const first = byId(app, 'fleet-operator-check-switch')[0]
    expect(first.props.checked).toBe(true)
    expect(first.props['aria-label']).toBe('Runner health')

    ;(first.props['onUpdate:checked'] as (value: boolean) => void)(false)
    expect(app.emitted('toggle')).toEqual([[{ id: 'runner_unhealthy', name: 'Runner health', enabled: false }]])

    const second = byId(app, 'fleet-operator-check-switch')[1]
    ;(second.props['onUpdate:checked'] as (value: boolean) => void)(true)
    expect(app.emitted('toggle')[1]).toEqual([{ id: 'job_silent', name: 'Silent jobs', enabled: true }])
    app.unmount()
  })

  it('an outcome this web does not know degrades to a readable text with the age', () => {
    const app = mount({ checks: [check('job_silent', { lastOutcome: 'throttled' })], now: NOW })
    expect(app.textOf(byId(app, 'fleet-operator-check-last-run')[0])).toBe('Last run Throttled, 20s ago.')
    app.unmount()
  })
})
