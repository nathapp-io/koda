import { describe, test, expect } from '@jest/globals'
import { createI18n } from 'vue-i18n'
import { CELL_STATES } from '~/lib/fleet-credential-board'
import { ATTENTION_KINDS, CONDITION_TYPES, CREDENTIAL_WHY, SEVERITIES, TILE_IDS, UNDEPLOYED_STATES, UNPLACEABLE_VERDICTS } from '~/lib/fleet-dashboard-types'

const en = require('../../i18n/locales/en.json') as Record<string, unknown>
const zh = require('../../i18n/locales/zh.json') as Record<string, unknown>

type Tree = Record<string, unknown>

function at(tree: Tree, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (node as Tree | undefined)?.[key], tree)
}

function leafPaths(node: unknown, prefix = ''): string[] {
  if (node === null || typeof node !== 'object') return [prefix]
  return Object.entries(node as Tree).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key))
}

// The API's enumerations (S1 spec; slice 4 overview). Each one is rendered through a
// dynamic key (fleet.state.<STATE> ...), which used-keys-exist.spec cannot see.
const ENUMS: Record<string, string[]> = {
  'fleet.state': ['QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING', 'COMPLETED', 'FAILED', 'ESCALATED', 'CRASHED', 'CANCELLED'],
  'fleet.misfit': ['disabled', 'offline', 'budget_paused', 'labels', 'executor', 'protocol', 'provider_missing', 'provider_unavailable', 'sandbox', 'interaction', 'tools', 'approvals_relay', 'busy_repo', 'capacity', 'config_jobs', 'bot_review', 'bot_fix', 'bot_rulings', 'agents_run', 'builtin_explore', 'missions', 'job_variables', 'trust_domain', 'thread_capacity', 'thread_backend', 'thread_modes', 'thread_worktrees', 'threads_disabled', 'thread_write', 'thread_images', 'project_threads', 'workspace_threads'],
  'fleet.repoReason': [
    'github_app_not_configured', 'github_app_key_unreadable', 'app_not_installed', 'app_permissions_insufficient',
    'repo_not_found', 'provider_unreachable', 'provider_error', 'vcs_connection_missing', 'vcs_connection_mismatch',
    'vcs_encryption_key_missing', 'gitlab_token_invalid', 'gitlab_access_insufficient', 'gitlab_scope_missing',
    'push_not_supported', 'gitlab_credentials_missing', 'gitlab_host_invalid', 'gitlab_host_blocked', 'gitlab_host_unclassified',
    'gitlab_read_token_writable', 'gitlab_read_token_no_access', 'gitlab_project_mismatch',
  ],
  'fleet.common.ago': ['s', 'm', 'h', 'd'],
  'fleet.common.duration': ['s', 'm', 'h', 'd'],
  'fleet.repos.provider': ['github', 'gitlab'],
  'fleet.runners.chip.kind': ['api-key', 'oauth', 'exec', 'ambient', 'none'],
  'fleet.command': ['AGENT', 'CONFIG_DRIFT', 'CONFIG_EDIT', 'FIX', 'PHASE', 'PLAN', 'REVIEW', 'RUN', 'THREAD'],
  'fleet.fixOutcome': ['nothing', 'pushed'],
  'fleet.rulings.state': ['pending', 'applied', 'skipped', 'replaced'],
  'fleet.rulings.disposition': ['fixed', 'waived', 'overridden', 'confirmed', 'verified'],
  'fleet.rulings.skipReason': ['unknown-item', 'stale-key', 'already-settled', 'superseded-by-writer', 'ambiguous-item', 'echo-failed', 'recorder-failed', 'untrusted-pr', 'head-mismatch'],
  'fleet.config.group': ['config', 'constitution', 'context', 'profiles', 'rules'],
  'fleet.config.status': ['deleted', 'modified', 'new', 'unchanged'],
  'fleet.config.panel.mode': ['drift', 'edit', 'regenerate'],
  'fleet.config.panel.outcome': ['conflict', 'drift', 'invalid', 'no_changes', 'ok', 'pr_failed', 'push_failed', 'timeout'],
  'fleet.config.panel.files': ['conflict', 'drift', 'ok'],
  'fleet.config.problem': ['conflict', 'file_too_large', 'json', 'too_many', 'total_too_large'],
  'fleet.budgets.scope': ['global', 'project', 'repo', 'runner'],
  'fleet.budgets.scopeText': ['global', 'project', 'repo', 'runner'],
  'fleet.budgets.window': ['calendar_month_utc', 'lifetime'],
  'fleet.budgets.status': ['paused', 'warning', 'ok'],
  'fleet.budgets.runningJobs': ['finish', 'cancel'],
  'fleet.budgets.hardStop': ['on', 'off'],
  'fleet.budgets.banner': ['paused', 'warning', 'more', 'view', 'review'],
  'fleet.schedules.status': ['enabled', 'completed', 'finish_failed', 'no_progress', 'owner_lost_access', 'template_invalid', 'manual'],
  'fleet.flows.state': ['PENDING', 'APPROVED', 'RUNNING', 'WAITING_MERGE', 'WAITING_ANSWER', 'COMPLETED', 'STOPPED'],
  // missions-web US-005: the mission state chip renders `fleet.missions.state.<STATE>` through a dynamic
  // key, which used-keys-exist.spec cannot see. The set is the API's `MissionState` values.
  'fleet.missions.state': ['PENDING', 'RUNNING', 'PAUSED', 'STOPPED', 'COMPLETED'],
  'fleet.missions.phases.outcome': ['green', 'red', 'protected_paths', 'failed'],
  'fleet.missions.checkpoints.outcome': ['clean', 'findings', 'failed'],
  'fleet.missions.checkpoints.ciState': ['green', 'red', 'none'],
  'fleet.missions.checkpoints.severity': ['blocker', 'major', 'minor'],
  'fleet.missions.checkpoints.source': ['review', 'ruling', 'ci', 'protected'],
  'fleet.flows.featureState': ['PENDING', 'RUNNING', 'WAITING_ANSWER', 'READY', 'MERGED', 'COMPLETED', 'STOPPED'],
  'fleet.flows.step': ['SPEC_REVIEW', 'PLAN', 'PRD_REVIEW', 'RUN', 'REVIEW', 'RULE', 'FIX'],
  // thread-spec-panel-flow US-006/US-009: a bundle approval starts the flows of several repositories at once.
  'fleet.flows.detail.approvalModeValue': ['REQUEST', 'PRE_APPROVED', 'BUNDLE'],
  'fleet.schedules.form.placementMode': ['auto', 'labels', 'pin'],
  'fleet.approvals.type': ['budget_override_required', 'nax_bash_escalate', 'assistant_action'],
  'fleet.logs.streams': ['run', 'stdout', 'stderr'],
  'fleet.logs.notice': ['bundle', 'truncated', 'incomplete', 'expired', 'legacy'],
  'fleet.approvals.status': ['pending', 'approved', 'rejected', 'expired', 'cancelled'],
  'fleet.approvals.decision': ['allow', 'allow_for_job', 'deny', 'raise_budget_and_resume', 'keep_paused', 'approve', 'reject'],
  'fleet.approvals.resolvedBy': ['user', 'timeout', 'job_ended', 'superseded', 'manual_resume', 'window_reset', 'policy_deleted'],
  'fleet.approvals.requeueFailure': ['gone', 'activeJob', 'notCancelled', 'paused', 'unknown'],
  'fleet.approvals.tabs': ['pending', 'all'],
  'fleet.approvals.empty': ['pending', 'all'],
  'fleet.approvals.validation': ['amountInvalid', 'notAbove', 'commentTooLong'],
  'fleet.approvals.bash.action': ['allow', 'allow_for_job', 'deny'],
  'fleet.approvals.toast': ['raise_budget_and_resume', 'keep_paused', 'requeueFailed', 'allow', 'allow_for_job', 'deny', 'approve', 'reject'],
  'fleet.approvals.delivery': ['delivered', 'failed', 'waiting'],
  'fleet.bash.mode': ['raw', 'gated', 'escalate'],
  'fleet.analytics.groupBy': ['model', 'stage', 'role', 'repo', 'runner', 'feature', 'story', 'project'],
  'fleet.analytics.outcome': ['opened', 'promoted', 'escalated', 'skipped', 'other'],
  'fleet.analytics.ingestStatus': ['pending', 'running', 'done', 'partial', 'failed'],
  'fleet.dashboard.severity': ['error', 'warning'],
  'fleet.dashboard.tiles': ['runners', 'queued', 'running', 'attention'],
  'fleet.dashboard.attention.verdict': ['never', 'budget_paused', 'runners_paused', 'waiting_capacity', 'no_fit', 'no_runners', 'fits_not_placed', 'unknown'],
  'fleet.dashboard.attention.condition.credential': ['missing', 'unavailable', 'expired', 'expiring'],
  'fleet.credentials.state': ['ok', 'expiring', 'expired', 'unavailable', 'missing', 'unknown'],
  'fleet.credentials.profiles': ['profile', 'needs', 'needsValue', 'sandbox', 'differs', 'ready', 'absent', 'unknown'],
  'fleet.dashboard.attention.condition.interaction': ['base', 'profile'],
  'fleet.dashboard.attention.secretStore': ['locked', 'unreachable', 'body', 'levels'],
  'fleet.dashboard.attention.ciSync': ['failed', 'orphan', 'orphanTokenMissing', 'orphanTokenInvalid'],
  'fleet.dashboard.attention.releaseUndeployed': ['behind', 'unread'],
  // operator-heartbeats-reminders US-010: a heartbeat item is worded from `heartbeat` (late or failed).
  'fleet.dashboard.attention.heartbeat': ['late', 'failed'],
  // The Operator page's Heartbeats section words a heartbeat's state and its two unit selects through
  // dynamic keys, so the sets are pinned here.
  'fleet.operator.heartbeats.state': ['waiting', 'ok', 'failed', 'late', 'unknown'],
  'fleet.operator.heartbeats.unit': ['minutes', 'hours', 'days'],
  // operator-actions US-013: the Actions section words an action's name through `switch.<id>.*` and a
  // log row through `log.<kind>.<outcome>`, both dynamic keys the source scan cannot see.
  'fleet.operator.actions.switch': ['stop_job', 'restart_runner', 'rerun_ci', 'stop_leftovers'],
  'fleet.operator.actions.log.stop_leftovers': ['pending', 'cleaned', 'ended', 'not_cleaned'],
  'fleet.operator.actions.log.stop_job': ['pending', 'stopped', 'ended', 'not_stopped'],
  'fleet.operator.actions.log.restart_runner': ['pending', 'restarted', 'not_restarted'],
  // operator-ci-rerun US-013: the two failures of a rerun join the two failures of a stop and a restart,
  // and a rerun's own rows are worded from `log.rerun_ci.<outcome>`.
  'fleet.operator.actions.log.rerun_ci': ['pending', 'passed', 'failed_again', 'superseded', 'not_rerun'],
  // operator-ci-rerun US-013: a `ci_timed_out` item is worded from `attention.ciRun.<state>`; the three
  // jobs it names at most carry a second key for the ones left over, and two lines say why it is not rerun.
  'fleet.dashboard.attention.ciRun': [
    'timed_out', 'timed_outMore', 'rerunning', 'rerunningMore', 'failed_again', 'failed_againMore',
    'notRerunFailure', 'notRerunCancelled',
  ],
  'fleet.jobs.detail.pipeline.stage': ['stories', 'acceptance', 'regression', 'finish', 'review', 'gates', 'publish'],
  'fleet.jobs.detail.pipeline.state': ['pending', 'running', 'passed', 'failed', 'skipped', 'unknown'],
  'fleet.jobs.detail.pipeline.view': ['label', 'graph', 'list'],
  'fleet.jobs.detail.wipPush': ['pushed', 'none', 'failed'],
  // R3-30: the readopt reasons lib/fleet-job-reasons.ts maps to plain copy; an unknown detail falls back to `other`.
  'fleet.jobs.reasons.readopt': ['threadSessionEnded', 'configInterrupted', 'noProcess', 'runIdMismatch', 'staleHeartbeat', 'processGone', 'other'],
}

describe('Fleet locale parity (en and zh)', () => {
  test.each(['fleet', 'nav'])('%s has the same keys in en and zh, all non-empty', (subtree) => {
    const enNode = at(en, subtree)
    const zhNode = at(zh, subtree)
    expect(enNode).toBeDefined()
    expect(zhNode).toBeDefined()
    expect(leafPaths(zhNode).sort()).toEqual(leafPaths(enNode).sort())
    for (const leaf of leafPaths(zhNode)) {
      expect(String(at(zhNode as Tree, leaf) ?? '').trim()).not.toBe('')
    }
  })

  test.each(Object.entries(ENUMS))('%s covers exactly the API values', (path, values) => {
    expect(Object.keys(at(en, path) as Tree).sort()).toEqual([...values].sort())
  })

  test('US-015 unknown-item skip reason is translated in both locales (AC-3/4)', () => {
    expect(at(en, 'fleet.rulings.skipReason.unknown-item')).toBe('This PR has no nax item index (published before nax 0.91.2); re-run to republish')
    expect(String(at(zh, 'fleet.rulings.skipReason.unknown-item') ?? '').trim()).not.toBe('')
  })

  // thread-images US-013 AC-12: the queued-job notice words a `thread_images` misfit through
  // `fleet.misfit.<reason>`, so the key must exist in both locales. The ENUMS pin above locks the
  // English key set to the API's MisfitReason values; this one is the copy a person reads.
  test('AC-12: the thread-images misfit label is defined in both locales (US-013)', () => {
    expect(String(at(en, 'fleet.misfit.thread_images') ?? '').trim()).not.toBe('')
    expect(String(at(zh, 'fleet.misfit.thread_images') ?? '').trim()).not.toBe('')
  })

  // thread-grow-in-place US-015 AC-12: placement refuses a runner that cannot drive a PROJECT thread's worktrees with
  // the `thread_worktrees` misfit, which the queued-job notice words through `fleet.misfit.<reason>`. Both locales
  // must carry the copy a person reads.
  test('US-015 AC-12: the thread_worktrees placement misfit string exists in both en.json and zh.json', () => {
    expect(String(at(en, 'fleet.misfit.thread_worktrees') ?? '').trim()).not.toBe('')
    expect(String(at(zh, 'fleet.misfit.thread_worktrees') ?? '').trim()).not.toBe('')
  })

  // thread-images US-013: the attach control words a refused file through a dynamic key
  // (`fleet.threads.images.refused.<key>`, plus the chip's own labels), which used-keys-exist.spec
  // cannot see. The pin locks the key sets to what the control and checkImageFile answer with.
  test('the image attach keys cover exactly what the control renders (US-013)', () => {
    const refusalKeys = ['type', 'tooLarge', 'full', 'total']
    for (const locale of [en, zh]) {
      const refused = at(locale, 'fleet.threads.images.refused') as Tree | undefined
      expect(Object.keys(refused ?? {}).sort()).toEqual([...refusalKeys].sort())
      for (const key of refusalKeys) {
        expect(String(at(locale, `fleet.threads.images.refused.${key}`) ?? '').trim()).not.toBe('')
      }
      for (const key of ['attach', 'attachHint', 'uploading', 'progress', 'remove', 'expired', 'fullSize', 'open', 'close']) {
        expect(String(at(locale, `fleet.threads.images.${key}`) ?? '').trim()).not.toBe('')
      }
    }
  })

  test('trust-domain misfit labels are non-empty in both locales (AC-9)', () => {
    expect(String(at(en, 'fleet.misfit.trust_domain') ?? '').trim()).not.toBe('')
    expect(String(at(zh, 'fleet.misfit.trust_domain') ?? '').trim()).not.toBe('')
  })

  // Parity, not copy: rewording an English label must not fail a green test.
  test.each(['nav.fleetRunners', 'nav.fleetRepos', 'nav.fleetBudgets', 'nav.fleetApprovals', 'nav.fleetOverview'])('%s is translated in both locales', (key) => {
    expect(String(at(en, key) ?? '').trim()).not.toBe('')
    expect(String(at(zh, key) ?? '').trim()).not.toBe('')
  })

  // R3-32: the admin-dashboard link a project viewer gets for a configuration problem.
  test.each(['fleet.dashboard.attention.adminDetails'])('%s is translated in both locales', (key) => {
    expect(String(at(en, key) ?? '').trim()).not.toBe('')
    expect(String(at(zh, key) ?? '').trim()).not.toBe('')
  })

  test('nav has the project fleet jobs link (slice 4c)', () => {
    expect(at(en, 'nav.fleetJobs')).toBe(at(en, 'fleet.jobs.title'))
    expect(at(zh, 'nav.fleetJobs')).toBeTruthy()
  })

  test('AC-1/AC-2: builtin_explore has the specified English and distinct non-empty Chinese copy', () => {
    expect(at(en, 'fleet.misfit.builtin_explore')).toBe('nax on this runner has no built-in explore agent (upgrade nax and koda-runner)')
    expect(String(at(zh, 'fleet.misfit.builtin_explore') ?? '').trim()).not.toBe('')
    expect(at(zh, 'fleet.misfit.builtin_explore')).not.toBe(at(en, 'fleet.misfit.builtin_explore'))
  })

  test('job_variables tells the person to upgrade the runner, in both locales', () => {
    expect(at(en, 'fleet.misfit.job_variables')).toBe('This job has secrets to deliver and the runner is too old to deliver them (upgrade the runner)')
    expect(String(at(zh, 'fleet.misfit.job_variables') ?? '').trim()).not.toBe('')
    expect(at(zh, 'fleet.misfit.job_variables')).not.toBe(at(en, 'fleet.misfit.job_variables'))
  })

  test('AC-3: agents_run keeps its English capability message through vue-i18n', () => {
    const i18n = createI18n({ legacy: true, locale: 'en', messages: { en: en as never } })
    expect(i18n.global.t('fleet.misfit.agents_run')).toBe('nax on this runner cannot run agent tasks')
    expect(i18n.global.t('fleet.misfit.builtin_explore')).toBe('nax on this runner has no built-in explore agent (upgrade nax and koda-runner)')
    expect(i18n.global.t('fleet.misfit.agents_run')).not.toBe(i18n.global.t('fleet.misfit.builtin_explore'))
  })

  test('AC-9/AC-10: AGENT command and capability misfit labels are translated in both locales', () => {
    expect(at(en, 'fleet.command.AGENT')).toBe('Agent task')
    expect(at(en, 'fleet.misfit.agents_run')).toBe('nax on this runner cannot run agent tasks')
    expect(String(at(zh, 'fleet.command.AGENT') ?? '').trim()).not.toBe('')
    expect(String(at(zh, 'fleet.misfit.agents_run') ?? '').trim()).not.toBe('')
  })

  test('REVIEW labels are defined in Chinese', () => {
    expect(at(zh, 'fleet.command.REVIEW')).toBe('PR 评审')
    expect(at(zh, 'fleet.misfit.bot_review')).toBe('此运行器上的 nax 无法执行 PR 评审')
  })

  test('the schedule keys the pages render exist (S1b 3b)', () => {
    for (const key of [
      'fleet.schedules.title', 'fleet.schedules.detailTitle', 'fleet.jobs.schedules', 'fleet.jobs.detail.fromSchedule',
      'fleet.jobs.detail.openSchedule', 'fleet.jobs.detail.coalesced', 'fleet.schedules.history.storiesValue',
    ]) {
      expect(String(at(en, key) ?? '').trim()).not.toBe('')
    }
  })

  test('the approval keys the pages render exist (S1.5 1b)', () => {
    for (const key of [
      'fleet.approvals.title', 'fleet.approvals.subtitleProject', 'fleet.approvals.subtitleAdmin', 'fleet.approvals.readOnly',
      'fleet.approvals.linked', 'fleet.approvals.noProject', 'fleet.approvals.filters.allTypes',
      'fleet.approvals.summary.budget', 'fleet.approvals.summary.bash', 'fleet.approvals.budget.raise', 'fleet.approvals.budget.keep',
      'fleet.approvals.outcome.manualResume', 'fleet.approvals.outcome.requeueOk', 'fleet.approvals.badge.label', 'fleet.jobs.approvals',
    ]) {
      expect(String(at(en, key) ?? '').trim()).not.toBe('')
    }
  })

  test('no fleet message uses the vue-i18n plural or linked-message syntax by accident', () => {
    for (const leaf of leafPaths(at(en, 'fleet'))) {
      const value = String(at(en, `fleet.${leaf}`))
      expect(value).not.toMatch(/[|@]/)
    }
  })

  test.each(ATTENTION_KINDS)('operator check %s has a name and sentence in both locales', (kind) => {
    for (const locale of [en, zh]) {
      expect(String(at(locale, `fleet.operator.checks.${kind}.name`) ?? '').trim()).not.toBe('')
      expect(String(at(locale, `fleet.operator.checks.${kind}.description`) ?? '').trim()).not.toBe('')
    }
  })

  test('the dashboard pins match the wire value lists (D415)', () => {
    expect([...ENUMS['fleet.dashboard.severity']].sort()).toEqual([...SEVERITIES].sort())
    expect([...ENUMS['fleet.dashboard.tiles']].sort()).toEqual([...TILE_IDS].sort())
    expect([...ENUMS['fleet.dashboard.attention.releaseUndeployed']].sort()).toEqual([...UNDEPLOYED_STATES].sort())
    expect(['offline', 'credential', 'interaction', 'stale_nax', 'configuration', 'unresponsive'].sort()).toEqual([...CONDITION_TYPES].sort())
    expect(ENUMS['fleet.dashboard.attention.verdict'].filter((v) => v !== 'unknown').sort()).toEqual([...UNPLACEABLE_VERDICTS].sort())
    expect([...ENUMS['fleet.dashboard.attention.condition.credential']].sort()).toEqual([...CREDENTIAL_WHY].sort())
    expect(ENUMS['fleet.credentials.state'].filter((s) => s !== 'unknown').sort()).toEqual([...CELL_STATES].sort())
  })

  // US-007: composer, session controls and the E2E journey. `fleet.threads.refusal.<reason>`
  // is rendered through a dynamic key (composerState.reason), so used-keys-exist.spec cannot
  // see it; the pin below locks the key set to the API's ThreadSendRefusal values, plus the
  // composer/controls subtrees the page renders.
  test('the thread refusal keys cover exactly the ThreadSendRefusal values in both locales (US-007)', () => {
    // thread-steer US-007 adds `inputQueueFull`; the other eight stay unchanged and `turnRunning` stays in the set
    // even though the composer no longer derives it (the API still answers it from the send rules).
    const wireRefusalKeys = ['disabled', 'archived', 'costCap', 'budgetPaused', 'runnerOffline', 'runnerOutdated', 'closing', 'turnRunning', 'inputQueueFull']
    // pr-commands US-010/US-016 (STEER-SEC-1, STEER-BUG-4) adds the two keys the transcript renders instead of the
    // composer: `permissions` is the wire `errorReason` of a refused waiting batch, `couldNotSend` the web-only
    // fallback for an unknown reason. Both live in the same `fleet.threads.refusal` subtree, so the exact-keys
    // check pins them beside the send refusals rather than excluding them.
    const messageRefusalKeys = ['permissions', 'couldNotSend']
    const refusalKeys = [...wireRefusalKeys, ...messageRefusalKeys]
    for (const locale of [en, zh]) {
      const refusal = at(locale, 'fleet.threads.refusal') as Tree | undefined
      expect(Object.keys(refusal ?? {}).sort()).toEqual([...refusalKeys].sort())
      for (const key of refusalKeys) {
        expect(String(at(locale, `fleet.threads.refusal.${key}`) ?? '').trim()).not.toBe('')
      }
      expect(String(at(locale, 'fleet.threads.composer.readOnly') ?? '').trim()).not.toBe('')
      const composer = at(locale, 'fleet.threads.composer') as Tree | undefined
      const controls = at(locale, 'fleet.threads.controls') as Tree | undefined
      expect(Object.keys(composer ?? {}).length).toBeGreaterThan(1)
      expect(Object.keys(controls ?? {}).length).toBeGreaterThan(0)
    }
  })

  // thread-agents-modes US-011: the agent select and the REPO mode select render their labels through
  // dynamic keys (`fleet.threads.new.agent.<agent>`, `...mode.<mode>`, `...agent.reason.<reason>`),
  // which used-keys-exist.spec cannot see. This pin locks the key sets to the values the forms render.
  test('the new-thread agent and mode keys cover exactly the values the forms render (US-011)', () => {
    const agentKeys = ['native', 'claude', 'codex', 'cursor']
    const modeKeys = ['read', 'ask', 'full']
    const reasonKeys = ['notInstalled', 'notLoggedIn', 'notReady']
    for (const locale of [en, zh]) {
      for (const key of ['label', 'defaultModel', ...agentKeys]) {
        expect(String(at(locale, `fleet.threads.new.agent.${key}`) ?? '').trim()).not.toBe('')
      }
      const reasons = at(locale, 'fleet.threads.new.agent.reason') as Tree | undefined
      expect(Object.keys(reasons ?? {}).sort()).toEqual([...reasonKeys].sort())
      for (const key of modeKeys) {
        expect(String(at(locale, `fleet.threads.new.mode.${key}`) ?? '').trim()).not.toBe('')
      }
      expect(String(at(locale, 'fleet.threads.new.mode.label') ?? '').trim()).not.toBe('')
    }
  })

  test('US-007 AC-8: ACP probe and re-check labels exist in both locales', () => {
    const keys = [
      'fleet.threads.new.agent.probe.timeout', 'fleet.threads.new.agent.probe.unavailable',
      'fleet.threads.new.agent.probe.error', 'fleet.threads.new.agent.probe.unconfirmed',
      'fleet.threads.new.agent.probe.notLoggedIn', 'fleet.threads.new.agent.checkedAt',
      'fleet.threads.new.agent.recheck', 'fleet.threads.new.agent.recheckRequested',
      'fleet.threads.new.agent.rechecking',
    ]
    for (const locale of [en, zh]) {
      for (const key of keys) expect(String(at(locale, key) ?? '').trim()).not.toBe('')
      expect(Object.keys(at(locale, 'fleet.threads.new.agent.probe') as Tree).sort()).toEqual(['error', 'notLoggedIn', 'timeout', 'unavailable', 'unconfirmed'].sort())
      expect(String(at(locale, 'fleet.threads.new.agent.checkedAt'))).toContain('{time}')
    }
  })

  // thread-grow-in-place US-014: the thread page's worktree strip renders its own copy through
  // `fleet.threads.worktrees.*`. The generic parity case covers the whole fleet tree; this pin names the subtree so a
  // missing Chinese string is reported as the worktree strip's, and it fails when the subtree disappears from both.
  test('US-014 AC-14: every fleet.threads.worktrees.* key in en.json also exists in zh.json', () => {
    const enKeys = leafPaths(at(en, 'fleet.threads.worktrees'))
    expect(enKeys.length).toBeGreaterThan(0)
    for (const key of enKeys) {
      expect(String(at(en, `fleet.threads.worktrees.${key}`) ?? '').trim()).not.toBe('')
      expect(String(at(zh, `fleet.threads.worktrees.${key}`) ?? '').trim()).not.toBe('')
    }
    expect(leafPaths(at(zh, 'fleet.threads.worktrees')).sort()).toEqual([...enKeys].sort())
  })

  // operator-heartbeats-reminders US-010: the seventh check's name and sentence, and the two words a
  // heartbeat item renders through `fleet.dashboard.attention.heartbeat.<heartbeat>` (a dynamic key the
  // source scan cannot see).
  test('AC-15: the heartbeat check and the heartbeat attention words exist in both locales', () => {
    const keys = [
      'fleet.operator.checks.heartbeat_late.name',
      'fleet.operator.checks.heartbeat_late.description',
      'fleet.dashboard.attention.heartbeat.late',
      'fleet.dashboard.attention.heartbeat.failed',
    ]
    for (const locale of [en, zh]) {
      for (const key of keys) expect(String(at(locale, key) ?? '').trim()).not.toBe('')
    }
  })

  // thread-agents-modes US-012: the thread page's mode control renders `fleet.threads.mode.<mode>` and the approval
  // card names its two decisions, all through dynamic or two-letter keys a source scan cannot pin. The mode labels must
  // cover exactly the three `ThreadMode` values, and the approval keys the card and its badge render. B3 adds the two
  // wordings of a runner-refused decision. R3-25 adds one explanation per mode (`<mode>Hint`).
  // web-ux-round4-leftovers US-005 adds the closed-session note beside the buttons (`nextRun`).
  test('the thread page mode and approval keys cover exactly what the controls render (US-012)', () => {
    const modeKeys = ['read', 'ask', 'full']
    const modeHintKeys = ['readHint', 'askHint', 'fullHint']
    const modeNextRunKeys = ['nextRun']
    const approvalKeys = ['unsandboxed', 'webExposure', 'command', 'reason', 'approve', 'deny', 'awaiting', 'queued', 'retry', 'rejected', 'rejectedNoDetail', 'invisible', 'reviewCount', 'reviewShown', 'trust', 'trustExplain', 'omittedWarning', 'confirm', 'cancel', 'policyPending']
    for (const locale of [en, zh]) {
      const modes = at(locale, 'fleet.threads.mode') as Tree | undefined
      expect(Object.keys(modes ?? {}).sort()).toEqual(['label', 'noPermission', ...modeKeys, ...modeHintKeys, ...modeNextRunKeys].sort())
      for (const key of ['label', 'noPermission', ...modeKeys, ...modeHintKeys, ...modeNextRunKeys]) {
        expect(String(at(locale, `fleet.threads.mode.${key}`) ?? '').trim()).not.toBe('')
      }
      const approvals = at(locale, 'fleet.threads.approval') as Tree | undefined
      expect(Object.keys(approvals ?? {}).sort()).toEqual([...approvalKeys].sort())
      for (const key of approvalKeys) {
        expect(String(at(locale, `fleet.threads.approval.${key}`) ?? '').trim()).not.toBe('')
      }
    }
    // AC-12: the two decisions are worded per locale, never left as the English source in zh.
    expect(String(at(en, 'fleet.threads.approval.approve'))).toBe('Approve')
    expect(String(at(zh, 'fleet.threads.approval.approve'))).toBe('批准')
  })

  // thread-spec-panel-flow US-009: the spec panel renders its four tabs through `fleet.threads.specPanel.tab.<tab>`,
  // a dynamic key the source scan cannot see, and the rest of its copy through literal keys. The pin locks the tab
  // set to what `SPEC_PANEL_TABS` renders and checks every key the panel shows is translated in both locales.
  test('AC-10: Chinese spec refusal keys are translated and tooLarge interpolates its size', () => {
    const refusal = at(zh, 'fleet.threads.specRefusal') as Tree | undefined
    expect(Object.keys(refusal ?? {}).sort()).toEqual(['hashMismatch', 'notText', 'tooLarge', 'tooLargeNoSize', 'unreadable'])
    const i18n = createI18n({ legacy: true, locale: 'zh', messages: { zh: zh as never } })
    expect(i18n.global.t('fleet.threads.specRefusal.tooLarge', { size: 293 })).toBe('规格文件太大，无法显示（293 KiB，上限 256 KiB）。')
    for (const locale of [en, zh]) {
      for (const key of ['tooLarge', 'tooLargeNoSize', 'notText', 'unreadable', 'hashMismatch']) {
        expect(String(at(locale, `fleet.threads.specRefusal.${key}`) ?? '').trim()).not.toBe('')
      }
    }
  })

  test('the spec panel keys cover exactly the tabs and copy the panel renders (US-009)', () => {
    const tabKeys = ['spec', 'source', 'changes', 'flow']
    const panelKeys = [
      'title', 'worktree', 'tabs', 'openQuestions', 'ask', 'loading', 'empty', 'loadFailed',
      'draftAhead', 'missingBaseline', 'approximate',
    ]
    for (const locale of [en, zh]) {
      const tabs = at(locale, 'fleet.threads.specPanel.tab') as Tree | undefined
      expect(Object.keys(tabs ?? {}).sort()).toEqual([...tabKeys].sort())
      for (const key of [...tabKeys, ...panelKeys]) {
        const path = tabKeys.includes(key) ? `fleet.threads.specPanel.tab.${key}` : `fleet.threads.specPanel.${key}`
        expect(String(at(locale, path) ?? '').trim()).not.toBe('')
      }
      expect(String(at(locale, 'fleet.flows.detail.approvalModeValue.BUNDLE') ?? '').trim()).not.toBe('')
    }
  })
})

/**
 * worktree-cleanup US-009: the archive dialog's unpublished-work list, the worktree row's draft banner and removed
 * notice, and the runners page's Disk column. Every new string is defined in both locales under the same key, the
 * English source is the copy the acceptance criteria name, and the Chinese copy is real (never the English source
 * copied across).
 */
test('US-009 archive warning, draft banner, removed rows and Disk column strings exist in both locales (AC-13)', () => {
  const KEYS = [
    'fleet.threads.controls.archiveAnyway',
    'fleet.threads.controls.archiveUnpublishedHead',
    'fleet.threads.controls.unpublishedFiles',
    'fleet.threads.worktrees.draft.title',
    'fleet.threads.worktrees.draft.body',
    'fleet.threads.worktrees.draft.discardBody',
    'fleet.threads.worktrees.removed.prDone',
    'fleet.threads.worktrees.removed.idle',
    'fleet.runners.table.disk',
  ]
  for (const locale of [en, zh]) {
    for (const key of KEYS) {
      const value = String(at(locale, key) ?? '')
      expect(value.trim()).not.toBe('')
      expect(value).not.toContain('undefined')
    }
  }
  // The exact English copy the acceptance criteria quote.
  expect(at(en, 'fleet.threads.controls.archiveAnyway')).toBe('Archive anyway')
  expect(at(en, 'fleet.threads.controls.unpublishedFiles')).toBe('{count} files not published')
  expect(at(en, 'fleet.threads.worktrees.draft.title')).toBe('Draft not published')
  expect(at(en, 'fleet.threads.worktrees.removed.prDone')).toBe('Removed: feature done')
  expect(at(en, 'fleet.threads.worktrees.removed.idle')).toBe('Removed: idle 14 days')
  expect(at(en, 'fleet.runners.table.disk')).toBe('Disk')
  // The removed/draft sub-objects carry exactly the keys the row renders (dynamic lookups cannot be scanned).
  for (const locale of [en, zh]) {
    expect(Object.keys(at(locale, 'fleet.threads.worktrees.removed') as Tree).sort()).toEqual(['idle', 'prDone'])
    expect(Object.keys(at(locale, 'fleet.threads.worktrees.draft') as Tree).sort()).toEqual(['body', 'discardBody', 'title'])
  }
  // The Chinese copy is written, not the English source copied over.
  for (const key of KEYS) {
    expect(at(zh, key)).not.toBe(at(en, key))
  }
})

// mock-publish: the skip line and the draft banner look these keys up by value, so no source scan finds them.
test('mock-publish: every skip reason and the mock-only banner copy exist in both locales', () => {
  const KEYS = [
    ...['unsupported', 'fetch_failed', 'checksum_mismatch', 'unsafe_path', 'not_committed', 'too_many_paths', 'write_failed', 'other']
      .map(reason => `fleet.threads.bar.mockSkip.${reason}`),
    ...['title', 'body', 'discardBody'].map(key => `fleet.threads.worktrees.mockDraft.${key}`),
  ]
  for (const locale of [en, zh]) {
    for (const key of KEYS) expect(String(at(locale, key) ?? '').trim()).not.toBe('')
  }
})
