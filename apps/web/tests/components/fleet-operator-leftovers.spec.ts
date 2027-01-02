import { describe, expect, it } from '@jest/globals'
// eslint-disable-next-line @typescript-eslint/no-require-imports
import en from '../../i18n/locales/en.json'
// eslint-disable-next-line @typescript-eslint/no-require-imports
import zh from '../../i18n/locales/zh.json'
import { attentionMessage } from '~/lib/fleet-dashboard'
import type { AttentionItem } from '~/lib/fleet-dashboard-types'
import type { OperatorAction, OperatorActionSwitch } from '~/lib/fleet-operator-types'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

const actionList = webFile('components', 'fleet', 'operator', 'ActionList.vue')
const checkList = webFile('components', 'fleet', 'operator', 'CheckList.vue')
const at = (tree: Record<string, unknown>, path: string): unknown =>
  path.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree)
const leftovers: AttentionItem = {
  key: 'job_leftover:j1', kind: 'job_leftover', severity: 'warning', subjectType: 'job', subjectId: 'j1',
  subjectName: 'feature-a', projectSlug: 'koda', since: null, runnerName: 'runner-1',
  leftover: { processes: 3, programs: ['bun', 'node'] },
}
const action = (outcome: string): OperatorAction => ({
  id: 'a1', kind: 'stop_leftovers', outcome, subjectId: 'j1', subjectName: 'feature-a', projectSlug: 'koda',
  startedAt: '2026-10-05T11:58:00.000Z', finishedAt: null, silentSec: null, ignoredCancels: null,
  url: null, ciJobs: null, processes: 3, programs: ['bun', 'node'],
})
const switches: OperatorActionSwitch[] = [{ id: 'stop_leftovers', enabled: true }]
const mountActions = (outcome: string) => mountSfc(actionList, {
  props: { actions: switches, log: { records: [action(outcome)], total: 1, current: 1, size: 20, hasNext: false, hasPrev: false }, now: new Date('2026-10-05T12:00:00Z') },
  components: uiStubs,
  globals: { useI18n: () => enI18n() },
})
const itemId = (item: AttentionItem) => attentionMessage(item, '2026-10-05T12:00:00Z', new Date('2026-10-05T12:00:00Z'))

describe('operator leftover wording (US-017)', () => {
  it('AC-1: words leftover attention with process count, program names and runner', () => {
    expect(itemId(leftovers).summary).toEqual({
      key: 'fleet.dashboard.attention.jobLeftover',
      params: { n: 3, runner: 'runner-1' },
      names: { programs: ['bun', 'node'] },
    })
  })

  it('AC-2: uses the unknown fallback when leftover evidence is absent', () => {
    expect(itemId({ ...leftovers, leftover: undefined }).summary?.key).toBe('fleet.dashboard.attention.unknown')
  })

  it('AC-3: the leftover check list shows its name and sentence in English and Chinese', () => {
    for (const [locale, tree] of [['en', en as Record<string, unknown>], ['zh', zh as Record<string, unknown>]] as const) {
      const translate = (key: string) => String(at(tree, key) ?? key)
      const app = mountSfc(checkList, {
        props: { checks: [{ id: 'job_leftover', enabled: true, lastRunAt: null, lastOutcome: null, openFindings: 0 }], now: new Date('2026-10-05T12:00:00Z') },
        components: uiStubs,
        globals: { useI18n: () => ({ t: translate, te: (key: string) => at(tree, key) !== undefined }) },
      })
      expect(app.textOf(app.find('[data-testid="fleet-operator-check-name"]')[0])).toBe(at(tree, 'fleet.operator.checks.job_leftover.name'))
      expect(app.textOf(app.find('[data-testid="fleet-operator-check-description"]')[0])).toBe(at(tree, 'fleet.operator.checks.job_leftover.description'))
      app.unmount()
      expect([locale, String(at(tree, 'fleet.operator.checks.job_leftover.description') ?? '').trim().length > 0]).toEqual([locale, true])
    }
  })

  it('AC-4: shows the stop_leftovers switch name and description', () => {
    const app = mountActions('pending')
    const row = app.find('[data-testid="fleet-operator-action"]')[0]
    expect(app.textOf(row)).toContain('Stop leftover processes')
    expect(app.textOf(row)).toContain('only processes marked by a finished job')
    app.unmount()
  })

  it('AC-5: words cleaned leftovers and links the action to its job', () => {
    const app = mountActions('cleaned')
    expect(app.find('[data-testid="fleet-operator-action-log-link"]')[0].props.to).toBe('/koda/fleet/jobs/j1')
    expect(app.textOf(app.find('[data-testid="fleet-operator-action-log-sentence"]')[0])).toBe('Stopped 3 leftover processes: bun, node.')
    app.unmount()
  })

  it('AC-6: marks a not_cleaned leftover action as an error', () => {
    const app = mountActions('not_cleaned')
    expect(app.find('[data-testid="fleet-operator-action-log-error"]')).toHaveLength(1)
    app.unmount()
  })

  it('AC-7: words a pending leftover action with its process evidence', () => {
    const app = mountActions('pending')
    expect(app.textOf(app.find('[data-testid="fleet-operator-action-log-sentence"]')[0])).toBe('Stopping 3 leftover processes: bun, node.')
    app.unmount()
  })

  it('words a dropped leftover stop: the job was started again or is gone, not ended', () => {
    const app = mountActions('ended')
    expect(app.textOf(app.find('[data-testid="fleet-operator-action-log-sentence"]')[0]))
      .toBe('No longer needed: the job was started again or no longer exists. Leftover processes: 3 (bun, node).')
    expect(app.find('[data-testid="fleet-operator-action-log-error"]')).toHaveLength(0)
    app.unmount()
    expect(at(zh as Record<string, unknown>, 'fleet.operator.actions.log.stop_leftovers.ended'))
      .toBe('不再需要：任务已重新开始或已不存在。遗留进程：{processes} 个（{programs}）。')
  })

  it('AC-8: notification has runner and feature text in both locales', () => {
    for (const [locale, tree] of [['en', en as Record<string, unknown>], ['zh', zh as Record<string, unknown>]] as const) {
      const value = at(tree, 'notifications.kinds.operator_leftovers_not_cleaned')
      expect([locale, typeof value === 'string' && value.includes('{runner}') && value.includes('{feature}')]).toEqual([locale, true])
    }
  })

  it('AC-9: restart continues to use ignoredCancels and keeps its runner link with leftover fields null', () => {
    const restart: OperatorAction = { ...action('restarted'), kind: 'restart_runner', outcome: 'restarted', subjectId: 'r1', subjectName: 'runner-1', projectSlug: null, ignoredCancels: 2, processes: null, programs: null }
    const app = mountSfc(actionList, {
      props: { actions: [], log: { records: [restart], total: 1, current: 1, size: 20, hasNext: false, hasPrev: false }, now: new Date('2026-10-05T12:00:00Z') },
      components: uiStubs, globals: { useI18n: () => enI18n() },
    })
    expect(app.find('[data-testid="fleet-operator-action-log-link"]')[0].props.to).toBe('/admin/fleet/runners')
    expect(app.textOf(app.find('[data-testid="fleet-operator-action-log-sentence"]')[0])).toBe('Runner restarted. Ignored cancels: 2.')
    app.unmount()
  })
})
