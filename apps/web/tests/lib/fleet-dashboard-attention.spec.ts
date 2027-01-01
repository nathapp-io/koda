import { describe, expect, test } from '@jest/globals'
import { attentionLink, attentionMessage, digestChips, renderText, severityOf } from '~/lib/fleet-dashboard'
import type { AttentionMessage } from '~/lib/fleet-dashboard'
import type { AttentionItem } from '~/lib/fleet-dashboard-types'
// eslint-disable-next-line @typescript-eslint/no-require-imports
import enJson from '../../i18n/locales/en.json'
// eslint-disable-next-line @typescript-eslint/no-require-imports
import zhJson from '../../i18n/locales/zh.json'
import { enI18n } from '../helpers/fleet-harness'

/** One key of a locale tree, so an assertion reads the copy a person reads. */
function copy(locale: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale)
}

const GEN = '2026-10-05T12:00:00.000Z'
const NOW = new Date('2026-10-05T12:00:10.000Z')
const { t, te } = enI18n()

const item = (over: Partial<AttentionItem>): AttentionItem => ({
  key: 'job_silent:j1', kind: 'job_silent', severity: 'warning', subjectType: 'job', subjectId: 'j1',
  subjectName: 'subtract', projectSlug: 'koda', since: '2026-10-05T11:56:50.000Z', ...over,
})

/** The message as the browser shows it: summary, then one line per detail, then the "more" line. */
function words(m: AttentionMessage): string[] {
  return [
    ...(m.summary ? [renderText(m.summary, t, te)] : []),
    ...m.details.map((d) => renderText(d, t, te)),
    ...(m.more > 0 ? [t('fleet.dashboard.attention.more', { n: m.more })] : []),
  ]
}

describe('attentionMessage (D418)', () => {
  test('a silent running job: heartbeat age advanced to now, and the runner', () => {
    const m = attentionMessage(item({ stage: 'running', silentSec: 190, runnerName: 'wk-mac' }), GEN, NOW)
    expect(words(m)).toEqual(['No heartbeat for 3m on wk-mac'])
  })

  test('an assigned job that never started', () => {
    const m = attentionMessage(item({ stage: 'starting', silentSec: 360, runnerName: 'wk-mac' }), GEN, NOW)
    expect(words(m)).toEqual(['Assigned to wk-mac 6m ago, not started'])
  })

  test('a silent job whose runner name is unknown says so instead of printing null', () => {
    const m = attentionMessage(item({ stage: 'running', silentSec: 200, runnerName: null }), GEN, NOW)
    expect(words(m)).toEqual(['No heartbeat for 3m on Unknown'])
  })

  test('AC-2: job_long includes its running duration and runner in both locales', () => {
    const message = attentionMessage(item({ kind: 'job_long', runningSec: 3900, runnerName: 'worker-7' }), GEN, NOW)
    expect(message.summary?.key).toBe('fleet.dashboard.attention.jobLong.body')
    expect(message.summary?.params).toEqual({ runner: 'worker-7' })
    expect(message.summary?.ages).toEqual({ age: { n: 1, unit: 'h' } })
    for (const locale of [enJson as Record<string, unknown>, zhJson as Record<string, unknown>]) {
      const template = String(copy(locale, message.summary?.key ?? '') ?? '').trim()
      expect(template).not.toBe('')
      expect(template).toContain('{age}')
      expect(template).toContain('{runner}')
    }
    expect(words(message)).toEqual(['Running for 1h on worker-7'])
  })

  test('AC-3: unresponsive condition includes the ignored job count in both locales', () => {
    const message = attentionMessage(item({ kind: 'runner_unhealthy', conditions: [{ type: 'unresponsive', ignoredCancels: 3 }] }), GEN, NOW)
    expect(message.details[0]).toEqual({ key: 'fleet.dashboard.attention.condition.unresponsive', params: { n: 3 } })
    for (const locale of [enJson as Record<string, unknown>, zhJson as Record<string, unknown>]) {
      const template = String(copy(locale, message.details[0].key) ?? '').trim()
      expect(template).not.toBe('')
      expect(template).toContain('{n}')
    }
  })

  test('approvals: count and the oldest age', () => {
    const m = attentionMessage(item({ kind: 'job_waiting_approval', key: 'job_waiting_approval:j1', pending: 2, oldestSec: 170 }), GEN, NOW)
    expect(words(m)).toEqual(['2 approval(s) pending, oldest 3m'])
  })

  test('unplaceable: the verdict, one line per shown runner with its translated reason, and the rest counted', () => {
    const m = attentionMessage(item({
      kind: 'job_unplaceable', key: 'job_unplaceable:j1', verdict: 'no_fit',
      reasons: [{ runnerName: 'linux-1', reason: 'provider_missing' }, { runnerName: 'wk-mac', reason: 'offline' }], reasonsTotal: 5,
    }), GEN, NOW)
    expect(words(m)).toEqual([
      'No runner fits right now',
      'linux-1: A profile needs a provider the runner has no credential for',
      'wk-mac: Runner is offline',
      'and 3 more runner(s)',
    ])
  })

  test.each([
    ['never', 'No runner can ever run this'],
    ['budget_paused', 'Budget paused; this job will be cancelled'],
    ['runners_paused', 'Every runner is budget-paused'],
    ['waiting_capacity', 'Waiting for a free runner'],
    ['no_runners', 'No runner can take this job'],
    ['fits_not_placed', 'A runner fits but the job has not been placed'],
  ])('verdict %s', (verdict, text) => {
    expect(words(attentionMessage(item({ kind: 'job_unplaceable', verdict, reasons: [] }), GEN, NOW))).toEqual([text])
  })

  test('a runner: no summary, one line per condition', () => {
    const m = attentionMessage(item({
      kind: 'runner_unhealthy', key: 'runner_unhealthy:r1', subjectType: 'runner', subjectId: 'r1', subjectName: 'wk-mac', projectSlug: null,
      conditions: [
        { type: 'offline', jobsHeld: 2 },
        { type: 'credential', providerId: 'deepseek', why: 'expired' },
        { type: 'credential', providerId: 'anthropic', why: 'missing' },
        { type: 'credential', providerId: 'openai', why: 'unavailable' },
        { type: 'stale_nax', version: '0.83.1', latest: '0.83.3' },
      ],
    }), GEN, NOW)
    expect(m.summary).toBeNull()
    expect(words(m)).toEqual([
      'Offline, holding 2 job(s)',
      'API key for deepseek has expired',
      'No credential for anthropic',
      'Credential for openai is unavailable',
      'nax 0.83.1 is behind 0.83.3',
    ])
  })

  test('#207: an interaction condition names the plugin, the code, and the profile or the base config', () => {
    const m = attentionMessage(item({
      kind: 'runner_unhealthy', key: 'runner_unhealthy:r1', subjectType: 'runner', subjectId: 'r1', subjectName: 'wk-mac', projectSlug: null,
      conditions: [
        { type: 'interaction', plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' },
        { type: 'interaction', code: 'WEBHOOK_URL_MISSING', profile: 'fast' },
      ],
    }), GEN, NOW)
    expect(words(m)).toEqual([
      'nax interaction plugin telegram cannot start (TELEGRAM_NOT_CONFIGURED)',
      'Profile fast: nax interaction plugin - cannot start (WEBHOOK_URL_MISSING)',
    ])
  })

  test('project scope: offline without held jobs, and the collapsed configuration condition', () => {
    const m = attentionMessage(item({
      kind: 'runner_unhealthy', subjectType: 'runner', projectSlug: null,
      conditions: [{ type: 'offline', jobsHeld: 0 }, { type: 'configuration' }],
    }), GEN, NOW)
    expect(words(m)).toEqual(['Offline', 'Configuration problem (ask a fleet admin)'])
  })

  test('newer API values degrade to generic text, never a key path (Review Focus 4)', () => {
    expect(words(attentionMessage(item({ kind: 'job_cursed' }), GEN, NOW))).toEqual(['Needs attention'])
    expect(words(attentionMessage(item({ kind: 'job_unplaceable', verdict: 'moon_phase', reasons: [{ runnerName: 'r', reason: 'gremlins' }] }), GEN, NOW)))
      .toEqual(['Not placed', 'r: gremlins'])
    expect(words(attentionMessage(item({ kind: 'runner_unhealthy', conditions: [{ type: 'overheated' }, { type: 'credential', providerId: 'x', why: 'stolen' }] }), GEN, NOW)))
      .toEqual(['Problem: overheated', 'Credential for x is unavailable'])
  })
})

describe('a runner item with no conditions (final review)', () => {
  test('still says it needs attention instead of rendering nothing', () => {
    for (const conditions of [[], undefined]) {
      const m = attentionMessage(item({ kind: 'runner_unhealthy', subjectType: 'runner', projectSlug: null, conditions }), GEN, NOW)
      expect(words(m)).toEqual(['Needs attention'])
    }
  })
})

describe('a secret store that is unavailable', () => {
  const store = (over: Partial<AttentionItem> = {}) => item({
    kind: 'secret_store_unavailable', key: 'secret_store:bao', severity: 'error', subjectType: 'secret_store', subjectId: 'bao',
    subjectName: 'bao', projectSlug: null, storeId: 'bao', state: 'locked', levels: ['LOW', 'STANDARD'], ...over,
  })
  const said = (over: Partial<AttentionItem> = {}) => {
    const m = attentionMessage(store(over), GEN, NOW)
    return [...(m.title ? [renderText(m.title, t, te)] : []), ...words(m)]
  }

  test.each([
    ['locked', 'Secret store bao is locked'],
    ['unreachable', 'Secret store bao cannot be reached'],
  ])('%s: title, body and the bound levels', (state, title) => {
    expect(said({ state })).toEqual([title, 'Jobs that need its secrets fail at start until it is back.', 'Levels: Low, Standard'])
  })

  test.each([[[]], [undefined]])('without levels (%p) there is no levels line', (levels) => {
    expect(said({ levels })).toEqual(['Secret store bao is locked', 'Jobs that need its secrets fail at start until it is back.'])
  })

  test('a newer state degrades to the generic line', () => {
    expect(said({ state: 'sealed_twice' })).toEqual(['Needs attention'])
  })

  test('opens the admin secrets page in the admin scope', () => {
    expect(attentionLink(store(), 'global', true)).toBe('/admin/fleet/secrets')
    expect(attentionLink(store(), 'global', false)).toBeNull()
    expect(attentionLink(store(), 'global')).toBeNull()
    expect(attentionLink(store(), 'project', true)).toBeNull()
  })
})

describe('ci_timed_out (US-013)', () => {
  /** A stored CI run that ran out of time: the run's url, the jobs that hit the limit and what became of it. */
  const run = (over: Partial<NonNullable<AttentionItem['ciRun']>> = {}): NonNullable<AttentionItem['ciRun']> => ({
    repo: 'acme/web', prNumber: 15, url: 'https://github.com/acme/web/actions/runs/42',
    jobs: ['test', 'build'], blockedBy: null, state: 'timed_out', ...over,
  })
  const timedOut = (over: Partial<AttentionItem> = {}) => item({
    key: 'ci_timed_out:c1', kind: 'ci_timed_out', severity: 'warning', subjectType: 'ci_run', subjectId: 'c1',
    subjectName: 'CI on #15', projectSlug: 'koda', since: '2026-10-05T11:54:00.000Z', ciRun: run(), ...over,
  })
  const said = (over: Partial<AttentionItem> = {}): string[] => words(attentionMessage(timedOut(over), GEN, NOW))

  test('AC-1: a run at its first attempt says which jobs hit the time limit', () => {
    expect(said()).toEqual(['Hit the time limit: test, build'])
  })

  test('AC-2: another failed job says why the run is not rerun', () => {
    expect(said({ ciRun: run({ blockedBy: 'failure' }) }))
      .toEqual(['Hit the time limit: test, build', 'Not rerun: another job of this run failed.'])
  })

  test('AC-3: a person who cancelled the run says so instead', () => {
    expect(said({ ciRun: run({ blockedBy: 'cancelled' }) }))
      .toEqual(['Hit the time limit: test, build', 'Not rerun: a person cancelled the run.'])
  })

  test('AC-4: a run that failed again after a rerun has a sentence of its own', () => {
    const again = said({ ciRun: run({ state: 'failed_again' }) })
    expect(again).toEqual(['Failed again after a rerun: test, build'])
    expect(again[0]).not.toBe(said()[0])
  })

  test('AC-5: a rerun in flight has a sentence of its own', () => {
    const rerunning = said({ ciRun: run({ state: 'rerunning' }) })
    expect(rerunning).toEqual(['Running again after a time limit: test, build'])
    expect(rerunning[0]).not.toBe(said()[0])
    // Only the first attempt says why it was not rerun: a rerun in flight is not blocked.
    expect(said({ ciRun: run({ state: 'rerunning', blockedBy: 'failure' }) }))
      .toEqual(['Running again after a time limit: test, build'])
  })

  test('AC-6: three of five jobs are named, then how many more', () => {
    expect(said({ ciRun: run({ state: 'rerunning', jobs: ['unit', 'e2e', 'lint', 'docs', 'pack'] }) }))
      .toEqual(['Running again after a time limit: unit, e2e, lint and 2 more'])
  })

  test('exactly three jobs are named without a count of the rest', () => {
    expect(said({ ciRun: run({ jobs: ['unit', 'e2e', 'lint'] }) })).toEqual(['Hit the time limit: unit, e2e, lint'])
  })

  test('a state or a run this web does not know needs attention instead of printing a key', () => {
    expect(said({ ciRun: run({ state: 'melted' }) })).toEqual(['Needs attention'])
    expect(said({ ciRun: undefined })).toEqual(['Needs attention'])
  })

  test('the words of every state exist in both locales', () => {
    const keys = ['timed_out', 'timed_outMore', 'rerunning', 'rerunningMore', 'failed_again', 'failed_againMore',
      'notRerunFailure', 'notRerunCancelled'].map((k) => `fleet.dashboard.attention.ciRun.${k}`)
    for (const locale of [enJson as Record<string, unknown>, zhJson as Record<string, unknown>]) {
      for (const key of keys) expect(String(copy(locale, key) ?? '').trim()).not.toBe('')
    }
  })

  test('AC-7: the item links to the run when its url is https', () => {
    expect(attentionLink(timedOut(), 'global')).toBe('https://github.com/acme/web/actions/runs/42')
    expect(attentionLink(timedOut(), 'project')).toBe('https://github.com/acme/web/actions/runs/42')
  })

  test('AC-8: a url that is not https is no link at all', () => {
    expect(attentionLink(timedOut({ ciRun: run({ url: 'javascript:alert(1)' }) }), 'global')).toBeNull()
    expect(attentionLink(timedOut({ ciRun: run({ url: 'http://github.com/acme/web/actions/runs/42' }) }), 'global')).toBeNull()
    expect(attentionLink(timedOut({ ciRun: run({ url: 'not a url' }) }), 'global')).toBeNull()
    expect(attentionLink(timedOut({ ciRun: undefined }), 'global')).toBeNull()
  })
})

describe('severityOf and attentionLink (D419)', () => {
  test('anything but error reads as a warning', () => {
    expect(severityOf(item({ severity: 'error' }))).toBe('error')
    expect(severityOf(item({ severity: 'warning' }))).toBe('warning')
    expect(severityOf(item({ severity: 'critical' }))).toBe('warning')
  })

  test('job items open the job page in both scopes', () => {
    expect(attentionLink(item({}), 'global')).toBe('/koda/fleet/jobs/j1')
    expect(attentionLink(item({}), 'project')).toBe('/koda/fleet/jobs/j1')
  })

  test('AC-12: a job waiting on approvals opens the project engine inbox', () => {
    expect(attentionLink(item({ kind: 'job_waiting_approval' }), 'project')).toBe('/koda/approvals')
    expect(attentionLink(item({ kind: 'job_waiting_approval' }), 'global')).toBe('/koda/approvals')
  })

  test('runner items open the admin Runners page only in the admin scope', () => {
    const runner = item({ kind: 'runner_unhealthy', subjectType: 'runner', subjectId: 'r1', projectSlug: null })
    expect(attentionLink(runner, 'global')).toBe('/admin/fleet/runners')
    expect(attentionLink(runner, 'project')).toBeNull()
  })

  test('a job item without a project slug has no link', () => {
    expect(attentionLink(item({ projectSlug: null }), 'global')).toBeNull()
  })
})

describe('heartbeat_late (US-010)', () => {
  /** A late heartbeat: due at 07:00, and the item was read at noon. */
  const beat = (over: Partial<AttentionItem> = {}) => item({
    key: 'heartbeat_late:h1', kind: 'heartbeat_late', severity: 'error', subjectType: 'heartbeat', subjectId: 'h1',
    subjectName: 'Database backup', projectSlug: null, since: '2026-10-05T07:00:00.000Z',
    lastPingAt: '2026-10-04T07:00:00.000Z', heartbeat: 'late', ...over,
  })

  test('AC-13: a failure reported and a late heartbeat answer two different keys, held by both locales', () => {
    const late = attentionMessage(beat(), GEN, NOW)
    const failed = attentionMessage(beat({ heartbeat: 'failed' }), GEN, NOW)
    expect(late.summary?.key).toBe('fleet.dashboard.attention.heartbeat.late')
    expect(failed.summary?.key).toBe('fleet.dashboard.attention.heartbeat.failed')
    expect(late.summary?.key).not.toBe(failed.summary?.key)
    for (const key of [late.summary?.key, failed.summary?.key]) {
      expect(String(copy(enJson as Record<string, unknown>, key ?? '') ?? '').trim()).not.toBe('')
      expect(String(copy(zhJson as Record<string, unknown>, key ?? '') ?? '').trim()).not.toBe('')
    }
  })

  test('a late heartbeat says for how long it has been late, measured from `since` to now', () => {
    expect(words(attentionMessage(beat(), GEN, NOW))).toEqual(['Late since 5h'])
  })

  test('a failed heartbeat says how long ago it reported the failure', () => {
    const failed = beat({ heartbeat: 'failed', since: '2026-10-05T11:40:00.000Z', lastPingAt: '2026-10-05T11:40:00.000Z' })
    expect(words(attentionMessage(failed, GEN, NOW))).toEqual(['Reported a failure 20m ago'])
  })

  test('a value this web does not know says it needs attention instead of printing a key path', () => {
    expect(words(attentionMessage(beat({ heartbeat: 'melted' }), GEN, NOW))).toEqual(['Needs attention'])
  })

  test('AC-14: a heartbeat opens the Operator page in the global scope and has no link in a project scope', () => {
    expect(attentionLink(beat(), 'global')).toBe('/admin/operator')
    expect(attentionLink(beat(), 'project')).toBeNull()
  })
})

describe('digestChips (D424)', () => {
  const chip = (c: Parameters<typeof digestChips>[0][number]) => {
    const [only] = digestChips([c])
    return [renderText(only.text, t, te), only.tone]
  }

  test('an unavailable credential says so in words', () => {
    expect(chip({ providerId: 'deepseek', available: false, kind: 'api-key', expiresAt: null, expired: false })).toEqual(['deepseek: unavailable', 'bad'])
  })

  test('no stored kind (exec, ambient or none) shows the provider alone', () => {
    expect(chip({ providerId: 'anthropic', available: true, kind: null, expiresAt: null, expired: false })).toEqual(['anthropic', 'ok'])
  })

  test('stored kinds reuse the runners chip keys', () => {
    expect(chip({ providerId: 'deepseek', available: true, kind: 'api-key', expiresAt: null, expired: false })).toEqual(['deepseek: API key', 'ok'])
    expect(chip({ providerId: 'claude', available: true, kind: 'oauth', expiresAt: '2026-11-01T00:00:00.000Z', expired: false }))
      .toEqual(['claude: OAuth until 2026-11-01', 'ok'])
    expect(chip({ providerId: 'claude', available: true, kind: 'oauth', expiresAt: '2026-10-01T00:00:00.000Z', expired: true }))
      .toEqual(['claude: OAuth, expired 2026-10-01', 'warn'])
    expect(chip({ providerId: 'x', available: true, kind: 'api-key', expiresAt: null, expired: true })).toEqual(['x: API key, expired', 'warn'])
  })

  test('one chip per credential, keyed by provider', () => {
    expect(digestChips([
      { providerId: 'a', available: true, kind: null, expiresAt: null, expired: false },
      { providerId: 'b', available: true, kind: null, expiresAt: null, expired: false },
    ]).map((c) => c.id)).toEqual(['credential:a', 'credential:b'])
  })
})

describe('ci_sync_failed', () => {
  const failed = (over: Partial<AttentionItem> = {}) => item({
    kind: 'ci_sync_failed', key: 'ci_sync_failed:s1', severity: 'error', subjectType: 'secret', subjectId: 's1',
    subjectName: 'NPM_TOKEN', projectSlug: 'web', failure: 'token_missing', failedTargets: 2,
    repos: ['acme/app.web', 'acme/site'], ...over,
  })
  const orphan = (over: Partial<AttentionItem> = {}) => failed({
    subjectType: 'ci_target', subjectId: 't1', failedTargets: 1, repos: ['acme/site'], failure: 'permission_missing', ...over,
  })

  test('says how many copies, which repos as they are named, and why', () => {
    expect(words(attentionMessage(failed(), GEN, NOW)))
      .toEqual(['CI copies that could not be updated: 2, in acme/app.web, acme/site. Reason: there is no CI sync token.'])
  })

  test('a reason this web does not know says so', () => {
    expect(words(attentionMessage(failed({ failure: 'gremlins' }), GEN, NOW))[0]).toContain('Reason: the reason is not known.')
  })

  test('the orphan form says the secret is deleted and what to do', () => {
    const [line] = words(attentionMessage(orphan(), GEN, NOW))
    expect(line).toContain('A copy of a deleted secret could not be removed from acme/site: koda may not write there.')
    expect(line).toContain('delete NPM_TOKEN there by hand')
  })

  test.each([
    ['token_missing', 'Set the CI sync token'],
    ['token_invalid', 'set a new CI sync token'],
  ])('a left-over copy stuck on %s says where to set the token', (failure, instruction) => {
    const [line] = words(attentionMessage(orphan({ failure }), GEN, NOW))
    expect(line).toContain(instruction)
    expect(line).toContain('CI target to any secret')
  })

  test('another reason does not mention the token', () => {
    expect(words(attentionMessage(orphan(), GEN, NOW))[0]).not.toContain('CI sync token')
  })

  test('a project item leads to that project\'s secrets, in both scopes', () => {
    expect(attentionLink(failed(), 'project')).toBe('/web/settings?tab=secrets')
    expect(attentionLink(failed(), 'global')).toBe('/web/settings?tab=secrets')
  })

  test('a global one leads to the admin secrets page only for who may open it', () => {
    expect(attentionLink(failed({ projectSlug: null }), 'global', true)).toBe('/admin/fleet/secrets')
    expect(attentionLink(failed({ projectSlug: null }), 'global', false)).toBeNull()
  })

  test('a left-over copy links only from its own project\'s dashboard', () => {
    expect(attentionLink(orphan(), 'project')).toBe('/web/settings?tab=secrets')
    expect(attentionLink(orphan(), 'global', true)).toBeNull()
    expect(attentionLink(orphan({ projectSlug: null }), 'global', true)).toBeNull()
  })
})
