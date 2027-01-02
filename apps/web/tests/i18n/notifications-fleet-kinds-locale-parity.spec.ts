import { describe, test, expect } from '@jest/globals'

const en = require('../../i18n/locales/en.json') as Record<string, unknown>
const zh = require('../../i18n/locales/zh.json') as Record<string, unknown>

type Tree = Record<string, unknown>
const at = (tree: Tree, path: string): unknown => path.split('.').reduce<unknown>((node, key) => (node as Tree | undefined)?.[key], tree)

// S4a contract: fleet kinds and the params each message may use.
const FLEET_KINDS: Record<string, string[]> = {
  job_escalated: ['repo'], job_failed: ['repo'], job_crashed: ['repo'], job_pr_opened: ['repo'],
  approval_requested: ['kind', 'repo'],
  action_requested: ['tool'],
  budget_warn: ['scope', 'spentUsd', 'amountUsd'], budget_hard_stop: ['scope', 'spentUsd', 'amountUsd'],
  runner_offline: ['runner'], credential_expiring: ['provider', 'runner', 'expiresAt'],
  ci_target_added: ['name', 'repo', 'place'],
  // operator-heartbeats-reminders US-011: the two heartbeat kinds, named after the heartbeat.
  heartbeat_late: ['name'], heartbeat_failed: ['name'],
  operator_job_stopped: ['repo', 'feature'], operator_job_not_stopped: ['repo', 'feature'],
  operator_runner_not_restarted: ['runner'],
  // operator-ci-rerun US-010/US-013: a rerun that failed again and one GitHub refused, named after
  // the repository and the run it belongs to.
  operator_ci_failed_again: ['repo', 'run'], operator_ci_not_rerun: ['repo', 'run'],
  operator_leftovers_not_cleaned: ['runner', 'feature'],
}

describe('notifications.kinds fleet strings (S4a Part D)', () => {
  test.each(Object.entries(FLEET_KINDS))('%s exists in en and zh with the same placeholders', (kind, params) => {
    for (const locale of [en, zh]) {
      const message = at(locale, `notifications.kinds.${kind}`)
      expect(typeof message).toBe('string')
      const used = [...(message as string).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
      expect(used).toEqual([...params].sort())
    }
  })
})
