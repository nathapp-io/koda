import { describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, localeI18n, uiStubs } from '../helpers/fleet-harness'
import type { FleetJobDto } from '../../lib/fleet-types'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import zhLocale from '../../i18n/locales/zh.json'

const webDir = path.join(__dirname, '../..')
const read = (...parts: string[]): string => readFileSync(path.join(webDir, ...parts), 'utf-8')
const list = read('pages', '[project]', 'fleet', 'index.vue')

/** The body of the object literal passed to useProjectEvents(...). */
const liveHandlers = (source: string): string => {
  const start = source.indexOf('useProjectEvents(')
  expect(start).toBeGreaterThan(-1)
  return source.slice(start, source.indexOf('\n})', start))
}

const listFixture = (over: Partial<FleetJobDto> = {}): FleetJobDto => ({
  id: 'j1', projectId: 'p1', repoId: 'r1', ref: 'main', command: 'RUN', feature: 'login', planFrom: null, profiles: [], maxCostUsd: '1',
  bashMode: 'raw', approvalTimeoutSec: 600, pendingApprovals: 0, selectorLabels: [], pinnedRunnerId: null,
  runnerId: null, leaseEpoch: 1, state: 'QUEUED', stateReason: null, requestedById: 'u1', requesterName: null, threadTitle: null,
  queuedAt: '2026-10-01T00:00:00Z', assignedAt: null, startedAt: null, finishedAt: null, cancelRequestedAt: null, naxRunId: null,
  naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null, costSpentUsd: '0',
  lastHeartbeatAt: null, finishResult: null, escalationReason: null, exitCode: null, resultBranch: null, resultSha: null,
  resultPrUrl: null, wipPush: null, stories: null, storiesTruncated: false, postRun: null, scheduleId: null, coalescedCount: 0,
  configEdit: null, workflow: null, ...over,
})

function mountJobs(jobs: FleetJobDto[], memberName: (id: string) => string | null = () => null, load = async () => true) {
  const noop = async (): Promise<void> => undefined
  return mountSfc(webFile('pages', '[project]', 'fleet', 'index.vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'demo' }, query: {} }),
      useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
      useI18n: () => enI18n(), useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      useFleetJobs: () => ({ jobs: ref(jobs), total: ref(jobs.length), hasNext: ref(false), load }),
      useFleetDispatchOptions: () => ({ repos: ref([]), runners: ref([]), repoName: () => 'repo', runnerName: () => null, load: noop }),
      useProjectMemberNames: () => ({ members: ref([]), nameOf: memberName, load: noop }),
      useProjectPermissions: () => ({ permissions: ref({ has: () => true }) }),
      useProjectEvents: noop,
    },
    components: { ...uiStubs, RepoConfigList: { template: '<div />' } },
  })
}

describe('fleet jobs list', () => {
  test('a second failure cannot restore rows from the old filter', async () => {
    let first = true
    const app = mountJobs([listFixture()], undefined, async () => {
      if (!first) throw new Error('offline')
      first = false
      return true
    })
    const settle = () => new Promise(resolve => setImmediate(resolve))
    try {
      await settle()
      ;(app.one('[data-testid="fleet-filter-chip-FAILED"]')?.props.onClick as () => void)()
      await settle()
      ;(app.one('[data-stub="error-state"]')?.props.onRetry as () => void)()
      await settle()
      expect(app.one('[data-testid="fleet-job-row-j1"]')).toBeUndefined()
      expect(app.one('[data-stub="error-state"]')).toBeDefined()
    } finally {
      app.unmount()
    }
  })

  test('AC-1: a THREAD row shows its title and API requester instead of identifiers', async () => {
    const mounted = mountJobs([listFixture({ command: 'THREAD', feature: 'thread-cm1', threadTitle: 'Fix login flow', requesterName: 'codex-bot' })])
    try {
      await new Promise((resolve) => { setImmediate(resolve) })
      const row = mounted.one('[data-testid="fleet-job-row-j1"]')
      expect(row).toBeDefined()
      if (!row) throw new Error('THREAD job row missing')
      expect(mounted.textOf(row)).toContain('Fix login flow')
      expect(mounted.textOf(row)).toContain('codex-bot')
      expect(mounted.textOf(row)).not.toContain('thread-cm1')
      expect(mounted.textOf(row)).not.toContain('Unknown member')
    }
    finally { mounted.unmount() }
  })

  test('AC-2: a requester who left is labelled Former member', async () => {
    const mounted = mountJobs([listFixture({ requestedById: 'gone', requesterName: null })])
    try {
      await new Promise((resolve) => { setImmediate(resolve) })
      const row = mounted.one('[data-testid="fleet-job-row-j1"]')
      expect(row).toBeDefined()
      if (!row) throw new Error('RUN job row missing')
      expect(mounted.textOf(row)).toContain('Former member')
    }
    finally { mounted.unmount() }
  })
  test('renders RUN, REVIEW, and FIX rows with the appropriate feature title and command label', async () => {
    const fixture = (id: string, command: FleetJobDto['command'], feature: string): FleetJobDto => ({
      id, projectId: 'p1', repoId: 'r1', ref: 'main', command, feature, planFrom: null, profiles: [], maxCostUsd: '1',
      bashMode: 'raw', approvalTimeoutSec: 600, pendingApprovals: 0, selectorLabels: [], pinnedRunnerId: null,
      runnerId: null, leaseEpoch: 1, state: 'QUEUED', stateReason: null, requestedById: 'u1', requesterName: null, threadTitle: null, queuedAt: '2026-10-01T00:00:00Z',
      assignedAt: null, startedAt: null, finishedAt: null, cancelRequestedAt: null, naxRunId: null, naxLogRunId: null,
      naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null, costSpentUsd: '0', lastHeartbeatAt: null,
      finishResult: null, escalationReason: null, exitCode: null, resultBranch: null, resultSha: null, resultPrUrl: null,
      wipPush: null, stories: null, storiesTruncated: false, postRun: null, scheduleId: null, coalescedCount: 0,
      configEdit: null, workflow: null,
    })
    const jobs = ref([fixture('review', 'REVIEW', 'review-pr-42'), fixture('fix', 'FIX', 'review-pr-42'), fixture('run', 'RUN', 'login')])
    const noop = async (): Promise<void> => undefined
    const mounted = mountSfc(path.join(__dirname, '../../pages/[project]/fleet/index.vue'), {
      globals: {
        useRoute: () => ({ params: { project: 'demo' }, query: {} }),
        useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
        useI18n: () => enI18n(), useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
        useFleetJobs: () => ({ jobs, total: ref(2), hasNext: ref(false), load: async () => true }),
        useFleetDispatchOptions: () => ({ repos: ref([]), runners: ref([]), repoName: () => 'repo', runnerName: () => null, load: noop }),
        useProjectMemberNames: () => ({ members: ref([]), nameOf: () => 'Member', load: noop }),
        useProjectPermissions: () => ({ permissions: ref({ has: () => true }) }),
        useProjectEvents: noop,
      },
      components: { ...uiStubs, RepoConfigList: { template: '<div />' } },
    })
    try {
      await new Promise((resolve) => { setImmediate(resolve) })
      const rows = mounted.find('[data-testid="fleet-job-row-review"]')
      expect(rows).toHaveLength(1)
      expect(mounted.textOf(rows[0])).toContain('PR #42')
      expect(mounted.textOf(rows[0])).toContain('PR review')
      const fixRow = mounted.one('[data-testid="fleet-job-row-fix"]')
      expect(fixRow).toBeDefined()
      if (fixRow) {
        expect(mounted.textOf(fixRow)).toContain('PR #42')
        expect(mounted.textOf(fixRow)).toContain('PR fix')
        expect(mounted.textOf(fixRow)).not.toContain('review-pr-42')
      }
      const runRow = mounted.one('[data-testid="fleet-job-row-run"]')
      expect(runRow).toBeDefined()
      if (runRow) expect(mounted.textOf(runRow)).toContain('login')
    }
    finally {
      mounted.unmount()
    }
  })
  test('renders the bot_fix placement reason in English', () => {
    const mounted = mountSfc(webFile('components', 'fleet', 'FleetPlacementResult.vue'), {
      props: {
        slug: 'demo', runnerName: () => null,
        result: { job: { id: 'j1' }, placement: { assigned: false, runnerId: null, misfits: [{ runnerId: 'r1', name: 'runner', reason: 'bot_fix' }] } },
      },
      globals: { useI18n: () => enI18n() },
      components: uiStubs,
    })
    try {
      expect(mounted.text()).toContain('nax on this runner cannot run PR fixes')
    }
    finally {
      mounted.unmount()
    }
  })

  test('renders the bot_review placement reason in English', () => {
    const mounted = mountSfc(webFile('components', 'fleet', 'FleetPlacementResult.vue'), {
      props: {
        slug: 'demo', runnerName: () => null,
        result: { job: { id: 'j1' }, placement: { assigned: false, runnerId: null, misfits: [{ runnerId: 'r1', name: 'runner', reason: 'bot_review' }] } },
      },
      globals: { useI18n: () => enI18n() },
      components: uiStubs,
    })
    try {
      expect(mounted.text()).toContain('nax on this runner cannot run PR reviews')
    }
    finally {
      mounted.unmount()
    }
  })

  test('loads through useFleetJobs with the four filters, sentinel for "all"', () => {
    expect(list).toContain('useFleetJobs(slug)')
    expect(list).toMatch(/state: group\.value \? undefined : pick\(filters\.state\)[\s\S]*repoId: pick\(filters\.repoId\)[\s\S]*runnerId: pick\(filters\.runnerId\)[\s\S]*requestedById: pick\(filters\.requestedById\)/)
    expect(list).toContain("const ALL = '__all__'")
  })

  test('a stale successful reload cannot clear the newest reload error or pending state', () => {
    expect(list).toContain('const reloadId = ++latestReloadId')
    expect(list).toMatch(/const accepted = await jobsApi\.load\([\s\S]*?if \(!accepted \|\| reloadId !== latestReloadId\) return/)
    expect(list).toMatch(/catch \(err: unknown\) \{[\s\S]*?if \(reloadId !== latestReloadId\) return/)
    expect(list).toMatch(/finally \{\s*if \(reloadId === latestReloadId\) pending\.value = false/)
  })

  test('US-005 (06-05): a failed background refresh keeps the rows and offers a persistent Retry', () => {
    // Only a background refresh of rows that are already listed is stale; a first or user-initiated
    // load (pending) still reports the error state.
    expect(list).toContain('const background = !pending.value && jobsApi.jobs.value.length > 0')
    expect(list).toContain('staleAt.value = background ? (refreshedAt.value ?? staleAt.value) : null')
    expect(list).toContain('staleAt.value = null')
    expect(list).toContain('data-testid="fleet-jobs-stale"')
    expect(list).toContain("t('common.staleSince', { time: dates.dateTime(staleAt) })")
    expect(list).toMatch(/data-testid="fleet-jobs-stale-retry" @click="reload\(\)"/)
    // Retry re-reads without moving focus: `reload()` never calls focusById.
    expect(list).not.toMatch(/data-testid="fleet-jobs-stale-retry"[^>]*focusById/)
  })

  test('refreshes on any fleet_job event, debounced, and cancels on unmount', () => {
    const handlers = liveHandlers(list)
    expect(handlers).toContain('onFleetJob: () => liveReload.trigger()')
    expect(handlers).toContain('onResync: () => liveReload.trigger()')
    expect(list).toMatch(/onBeforeUnmount\(\(\) => liveReload\.cancel\(\)\)/)
  })

  test('the dispatch button stays visible but disabled without fleet.job.dispatch, with a tooltip (#205, US-008)', () => {
    expect(list).toContain("const canDispatch = computed(() => permissions.value.has('fleet.job.dispatch'))")
    expect(list).toMatch(/<Button :disabled="!canDispatch"[^>]*data-testid="fleet-dispatch-button"/)
    expect(list).toContain("t('fleet.jobs.dispatchNoPermission')")
    expect(list).not.toContain('canWorkOnFleet')
  })

  test('the list stacks on narrow screens and names a requester who left', () => {
    expect(list).toContain('lg:grid-cols-')
    expect(list).not.toContain('overflow-x-auto')
    expect(list).toContain('jobRequesterLabel(job, people.nameOf, t)')
  })

  test('every member gets a Budgets button next to Dispatch (D187)', () => {
    expect(list).toMatch(/<Button variant="outline" data-testid="fleet-budgets-link" @click="navigateTo\(`\/\$\{slug\}\/fleet\/budgets`\)">/)
    expect(list.indexOf('fleet-budgets-link')).toBeLessThan(list.indexOf('fleet-dispatch-button'))
  })

  test('every member gets a Schedules button before Budgets (3b D216)', () => {
    expect(list).toMatch(/<Button variant="outline" data-testid="fleet-schedules-link" @click="navigateTo\(`\/\$\{slug\}\/fleet\/schedules`\)">/)
    expect(list.indexOf('fleet-schedules-link')).toBeLessThan(list.indexOf('fleet-budgets-link'))
  })

  test('every member gets an Approvals button first, pointing at the engine inbox (S1.5 1b D239, P3b US-007)', () => {
    expect(list).toMatch(/<Button variant="outline" data-testid="fleet-approvals-link" @click="navigateTo\(`\/\$\{slug\}\/approvals`\)">/)
    expect(list.indexOf('fleet-approvals-link')).toBeLessThan(list.indexOf('fleet-schedules-link'))
  })

  test('the list reloads on an approval_request event; the fleet_approval handler is gone (P3b US-007, 7c US-007)', () => {
    expect(liveHandlers(list)).toContain('onApprovalRequest: () => liveReload.trigger()')
    expect(liveHandlers(list)).not.toContain('onFleetApproval')
  })

  test('slice 4: the state filter is a single-select chip row that drives the same filters.state', () => {
    expect(list).toContain('data-testid="fleet-filter-state"')
    expect(list).toMatch(/:aria-pressed="filters\.state === chip\.value"/)
    expect(list).toMatch(/@click="filters\.state = chip\.value"/)
    expect(list).toContain('v-for="state in FLEET_JOB_STATES"')
    expect(list).toContain('data-testid="fleet-exact-state"')
    expect(list).toContain('data-testid="fleet-linked"')
    expect(list).toContain('<FilterBar columns="3">')
  })

  test('slice 4: the visible page lists running jobs first (lib-owned sort)', () => {
    expect(list).toContain("runningFirstJobs(jobsApi.jobs.value)")
    expect(list).toMatch(/<li v-for="job in sortedJobs"/)
  })

  test('a job with pending approvals is marked next to its state, and the list reloads on approval_request (spec §5)', () => {
    expect(list).toMatch(/<FleetJobStateBadge :state="job\.state" \/>\s*<Badge v-if="job\.pendingApprovals > 0"[^>]*:data-testid="`fleet-job-needs-approval-\$\{job\.id\}`"/)
    expect(list).toContain("t('fleet.jobs.needsApproval', { count: job.pendingApprovals })")
    expect(liveHandlers(list)).toContain('onApprovalRequest: () => liveReload.trigger()')
  })

  test('S3 §6: config jobs show a readable feature without changing RUN/REVIEW/FIX rendering', () => {
    expect(list).toContain('jobFeatureLabel(job, t)')
    expect(list).toContain("codeLabel(t, te, 'fleet.command', job.command)")
  })

  test('S3 §6: the fleet page shows the Repos card from the loaded dispatch options', () => {
    const list = readFileSync(path.join(__dirname, '../..', 'pages', '[project]', 'fleet', 'index.vue'), 'utf-8')
    expect(list).toContain("import RepoConfigList from '~/components/fleet/config/RepoConfigList.vue'")
    expect(list).toContain("permissions.has('fleet.repo.config.read')")
    expect(list).toContain(':slug="slug" :repos="options.repos.value" />')
  })
})

/**
 * P3b US-007: the browser journeys the fleet approvals run drive the approval engine's inbox, because the two
 * links they click (the jobs list's banner review link and the job page's Review callout) now open
 * `/<slug>/approvals`. The specs pin the engine route and row testids here, so a future edit cannot quietly point
 * one of them back at the fleet inbox US-007 deleted.
 */
describe('the approval journeys drive the engine inbox (P3b US-007)', () => {
  const journeys: Array<[string, string]> = [
    ['bash journey', read('tests', 'e2e', 'fleet-bash-approvals.e2e.spec.ts')],
    ['budget journey', read('tests', 'e2e', 'fleet-approvals.e2e.spec.ts')],
  ]
  /** The fleet inbox row testids, none of which the engine inbox renders. */
  const RETIRED = [
    'fleet-approval-row-',
    'fleet-approval-bash-',
    'fleet-approval-budget-panel',
    'fleet-approval-candidate-',
    'fleet-approval-amount',
    'fleet-approval-raise',
    'fleet-approval-outcome',
    'fleet-approval-requeue',
    'fleet-approval-countdown',
  ]

  test.each(journeys)('%s opens the engine inbox row it landed on', (_name, source) => {
    expect(source).toContain('/${SLUG}/approvals')
    expect(source).toContain('approval-request-row-${approval.id}')
  })

  test.each(journeys)('%s asserts no retired fleet inbox path or row testid', (_name, source) => {
    for (const retired of RETIRED) expect(source).not.toContain(retired)
  })
})

/**
 * US-005 AC-13 (K9): the jobs list repo filter tells two repos apart that share `owner/name`. Its
 * `SelectItem`s come from `repoChoices`, so the options a person picks from carry the host.
 */
describe('US-005 AC-13: the jobs list repo filter', () => {
  test('AC-13: the r1 and r2 options are labelled with their host', async () => {
    const noop = async (): Promise<void> => undefined
    const mounted = mountSfc(webFile('pages', '[project]', 'fleet', 'index.vue'), {
      globals: {
        useRoute: () => ({ params: { project: 'demo' }, query: {} }),
        useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
        useI18n: () => enI18n(), useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
        useFleetJobs: () => ({ jobs: ref([]), total: ref(0), hasNext: ref(false), load: async () => true }),
        useFleetDispatchOptions: () => ({
          repos: ref([
            { id: 'r1', owner: 'acme', name: 'app', host: 'https://gitlab.com', defaultBranch: 'main' },
            { id: 'r2', owner: 'acme', name: 'app', host: 'https://gitlab.example.com', defaultBranch: 'main' },
          ]),
          runners: ref([]), repoName: () => 'repo', runnerName: () => null, load: noop,
          moreRepos: ref(false), profileOptions: ref([]), labelOptions: ref([]),
        }),
        useProjectMemberNames: () => ({ members: ref([]), nameOf: () => 'Member', load: noop }),
        useProjectPermissions: () => ({ permissions: ref({ has: () => true }) }),
        useProjectEvents: noop,
      },
      components: { ...uiStubs, RepoConfigList: { template: '<div />' } },
    })
    try {
      await new Promise((resolve) => { setImmediate(resolve) })
      const items = mounted.find('SelectItem').filter((node) => node.props.value === 'r1' || node.props.value === 'r2')
      expect(items.map((node) => String(node.props.value))).toEqual(['r1', 'r2'])
      expect(items.map((node) => mounted.textOf(node))).toEqual([
        'acme/app (gitlab.com)',
        'acme/app (gitlab.example.com)',
      ])
    }
    finally {
      mounted.unmount()
    }
  })
})

/**
 * US-009: the "Needs attention" filter lists the newest attempt of each run only, so the hint under
 * the chips says so — in English and in Chinese, rendered by the page itself.
 */
describe('US-009: the Needs attention filter hint', () => {
  const mountAttention = (i18n: { t: (key: string, named?: Record<string, unknown>) => string; te: (key: string) => boolean }) => {
    const noop = async (): Promise<void> => undefined
    return mountSfc(webFile('pages', '[project]', 'fleet', 'index.vue'), {
      globals: {
        // The attention filter is in the URL, so the page renders the hint on its first render.
        useRoute: () => ({ params: { project: 'demo' }, query: { state: 'attention' } }),
        useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
        useI18n: () => i18n,
        useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
        useFleetJobs: () => ({ jobs: ref([]), total: ref(0), hasNext: ref(false), load: async () => true }),
        useFleetDispatchOptions: () => ({ repos: ref([]), runners: ref([]), repoName: () => 'repo', runnerName: () => null, load: noop }),
        useProjectMemberNames: () => ({ members: ref([]), nameOf: () => null, load: noop }),
        useProjectPermissions: () => ({ permissions: ref({ has: () => true }) }),
        useProjectEvents: noop,
      },
      components: { ...uiStubs, RepoConfigList: { template: '<div />' } },
    })
  }

  test('AC-13: the English hint says only the newest attempt of each run counts', async () => {
    const mounted = mountAttention(enI18n())
    try {
      await new Promise((resolve) => { setImmediate(resolve) })
      const text = mounted.text()
      expect(text).toContain('Needs attention')
      expect(text).toContain('Only the newest attempt of each run counts.')
    }
    finally { mounted.unmount() }
  })

  test('AC-14: the Chinese hint says only the newest attempt of each run counts', async () => {
    const mounted = mountAttention(localeI18n(zhLocale as Record<string, unknown>))
    try {
      await new Promise((resolve) => { setImmediate(resolve) })
      const text = mounted.text()
      // The chip proves the page rendered in Chinese; the hint states the newest-attempt rule.
      expect(text).toContain('需要关注')
      expect(text).toContain('每次运行只计算最新一次尝试')
    }
    finally { mounted.unmount() }
  })
})
