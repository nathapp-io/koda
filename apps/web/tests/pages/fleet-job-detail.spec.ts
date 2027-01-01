import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as Vue from 'vue'
import { computed, defineComponent, h, nextTick, ref, watch } from 'vue'
import { loadFleetJobDetail } from '~/lib/fleet-job-detail'
import { loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { ToastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import type { ApprovalRequestDetail, ApprovalRequestSummary } from '../../lib/approval-requests'
import type { HeldRequest } from '../../composables/useHeldRequests'
import type { DispatchResultDto, FleetJobDto } from '../../lib/fleet-types'
import type { ProjectEventHandlers } from '../../lib/project-event-stream'

const webDir = path.join(__dirname, '../..')
const read = (...parts: string[]): string => readFileSync(path.join(webDir, ...parts), 'utf-8')
const detail = read('pages', '[project]', 'fleet', 'jobs', '[id]', 'index.vue')
const timeline = read('components', 'fleet', 'FleetJobTimeline.vue')

/** The body of the object literal passed to useProjectEvents(...). */
const liveHandlers = (source: string): string => {
  const start = source.indexOf('useProjectEvents(')
  expect(start).toBeGreaterThan(-1)
  return source.slice(start, source.indexOf('\n})', start))
}

/**
 * The body of `reloadSilently`. US-005 gave it a request counter, so the assertions below read the
 * body instead of pinning the literal lines that used to open it — the invariant they keep is that a
 * live reload reads the job and bumps `analyticsReload`.
 */
const reloadSilentlyBody = (source: string): string => {
  const start = source.indexOf('async function reloadSilently()')
  expect(start).toBeGreaterThan(-1)
  return source.slice(start, source.indexOf('\n}', start))
}

describe('job detail', () => {
  test('a successful retry initializes events and display names after the first job request failed', async () => {
    let jobAvailable = false
    const initializeRelatedData = jest.fn()
    const loadJob = jest.fn(async () => jobAvailable)

    await loadFleetJobDetail(loadJob, initializeRelatedData)
    expect(initializeRelatedData).not.toHaveBeenCalled()

    jobAvailable = true
    await loadFleetJobDetail(loadJob, initializeRelatedData)

    expect(loadJob).toHaveBeenCalledTimes(2)
    expect(initializeRelatedData).toHaveBeenCalledTimes(1)
    expect(detail).toContain('onMounted(loadJobDetail)')
    expect(detail).toContain('@retry="loadJobDetail()"')
    expect(detail).toMatch(/function initializeRelatedData\(\): void[\s\S]*?loadEventsFrom\(1\)[\s\S]*?options\.load\(\)[\s\S]*?people\.load\(\)/)
    expect(detail).toContain('await loadFleetJobDetail(loadJob, initializeRelatedData)')
  })

  test('reacts only to events for this job and never flips pending from live handlers', () => {
    const handlers = liveHandlers(detail)
    expect(handlers).toContain('if (event.jobId === jobId) liveReload.trigger()')
    expect(handlers).not.toContain('loadJob(')
    expect(detail).toMatch(/async function reloadSilently\(\)[\s\S]*?catch \{/)
  })

  test('actions are gated by the pure permission helpers, one flag per key (Permissions P1 US-008)', () => {
    expect(detail).toContain("canCancel: permissions.value.has('fleet.job.cancel')")
    expect(detail).toContain("canRequeue: permissions.value.has('fleet.job.requeue')")
    expect(detail).toContain("canDispatch: permissions.value.has('fleet.job.dispatch')")
    // US-009: the dismiss and undismiss routes share fleet.job.dismiss, so one flag opens both.
    expect(detail).toContain("canDismiss: permissions.value.has('fleet.job.dismiss')")
    expect(detail).toContain('canCancelJob(job.value, viewer.value)')
    expect(detail).toContain('canRequeueJob(job.value, viewer.value)')
    expect(detail).toContain('canDismissJob(job.value, viewer.value)')
    expect(detail).toContain('canUndismissJob(job.value, viewer.value)')
    expect(detail).toContain('mayHaveBundle(job.value.state)')
    expect(detail).not.toContain('canWorkOnFleet')
  })

  test('a live reload catches up a bounded number of event pages; a failed event read is shown inline (US-005)', () => {
    expect(detail).toContain('const LIVE_CATCH_UP_PAGES = 10')
    expect(detail).toMatch(/for \(let i = 0; i < LIVE_CATCH_UP_PAGES && moreEvents\.value; i \+= 1\)/)
    // US-005 / finding 07-05: the page owns the event read, so a failed page is recorded and handed to
    // the timeline's inline error with a Retry — it is no longer only a toast beside "No events yet".
    expect(detail).toContain('void loadEventsFrom(1).catch(() => undefined)')
    expect(detail).not.toContain('void loadEventsFrom(1).catch((err: unknown) => toast.error(extractApiError(err)))')
    expect(detail).toMatch(/catch \(err: unknown\) \{\s*eventsFailed\.value = true\s*failedEventsPage\.value = pageNo/)
    expect(detail).toContain(':error="eventsFailed"')
    expect(detail).toContain('@retry="retryEvents"')
    expect(timeline).toContain("t('common.loadFailed')")
    expect(timeline).toContain('data-testid="fleet-job-timeline-retry"')
  })

  test('a requeue shows its placement without a link to this same job', () => {
    expect(detail).toContain('<FleetPlacementResult v-if="requeueResult"')
    expect(detail).toContain('hide-open-link')
  })

  test('cancel asks for confirmation first', () => {
    expect(detail).toContain('@click="confirmCancel = true"')
    expect(detail).toContain('data-testid="fleet-job-cancel-confirm"')
  })

  test('the timeline lists each transition once (server rows only) and names the dispatch row Queued', () => {
    expect(timeline).toContain('groupTimelineEvents(props.events)')
    expect(timeline).toContain("t('fleet.jobs.timeline.queued')")
    expect(timeline).not.toContain('timeline.reported')
  })

  test('the PR link is rendered only through safePrUrl, opened without opener', () => {
    expect(detail).toContain('safePrUrl(job.value?.resultPrUrl)')
    expect(detail).toMatch(/<a v-if="prUrl" :href="prUrl" target="_blank" rel="noopener noreferrer"/)
  })

  test('renders the story pipeline (graph/list) under the progress block (S2b j, spec J3)', () => {
    expect(detail).toContain("import FleetJobPipeline from '~/components/fleet/story-graph/FleetJobPipeline.vue'")
    expect(detail).toMatch(/<FleetJobProgress v-if="!configJob" :job="job" \/>\s*<FleetJobPipeline v-if="!configJob" :job="job" \/>/)
    expect(detail).not.toContain('FleetJobStories')
  })

  test('the pipeline follows live updates through the existing job reload only', () => {
    expect(liveHandlers(detail)).toContain('if (event.jobId === jobId) liveReload.trigger()')
    const body = reloadSilentlyBody(detail)
    expect(body).toContain('const next = await jobsApi.get(jobId)')
    expect(body).toContain('job.value = next')
  })

  test('a scheduled job links back to its schedule and shows merged fires (3b D216)', () => {
    expect(detail).toContain('<span v-if="job.scheduleId"')
    expect(detail).toContain(':to="`/${slug}/fleet/schedules/${job.scheduleId}`"')
    expect(detail).toContain('data-testid="fleet-job-schedule-link"')
    expect(detail).toContain("t('fleet.jobs.detail.coalesced', { count: job.coalescedCount })")
  })

  test('S1.5 2b / P3b US-007: callout, shell approvals line and approvals section read the engine', () => {
    expect(detail).toContain("import { useApprovalInbox } from '~/composables/useApprovalInbox'")
    expect(detail).toContain("import { inboxHref, pendingApproval, sortPendingRequests } from '~/lib/approval-requests'")
    expect(detail).toContain("import type { JobApprovalRow } from '~/composables/useApprovalInbox'")
    expect(detail).not.toContain('useFleetApprovals')
    expect(detail).toContain("import { useApprovalCountdown } from '~/composables/useApprovalCountdown'")
    expect(detail).toMatch(/const jobApprovals = ref<JobApprovalRow\[\]>\(\[\]\)/)
    expect(detail).toContain('await inbox.listForJob(jobId)')
    expect(detail).toMatch(/<div v-if="job\.pendingApprovals > 0"[^>]*data-testid="fleet-job-approval-callout"/)
    expect(detail).toContain(':to="reviewHref"')
    expect(detail).toContain('inboxHref(slug, soonestPending.value?.id)')
    expect(detail).toContain('bashSummary(t, job.bashMode, job.approvalTimeoutSec)')
    expect(detail).toMatch(/<FleetJobApprovals v-if="showApprovals" :slug="slug" :approvals="jobApprovals" :now="now" \/>/)
    expect(detail).toContain("job.value.bashMode !== 'raw' || jobApprovals.value.length > 0")
    expect(detail).toMatch(/async function reloadSilently\(\)[\s\S]*?await loadApprovals\(\)/)
    expect(timeline).toContain("case 'approval':")
  })

  test('P3b US-007: live reloads follow the engine approval notice; the fleet one is retired in 7c', () => {
    expect(liveHandlers(detail)).toContain('onApprovalRequest: () => liveReload.trigger()')
    expect(liveHandlers(detail)).not.toContain('onFleetApproval')
  })

  test('S2a §4.2: Logs link, expired bundle, timeline log rows, and a list reload for a new attempt (D357)', () => {
    expect(detail).toContain('data-testid="fleet-job-logs-link"')
    expect(detail).toContain('const logsHref = `/${slug}/fleet/jobs/${jobId}/logs`')
    expect(detail).toContain(':disabled="busy || bundleExpired"')
    expect(detail).toContain("bundleExpired ? t('fleet.jobs.actions.bundleExpired') : t('fleet.jobs.actions.bundle')")
    expect(detail).toContain('if (err instanceof ApiError && err.code === 410) bundleGone.value = true')
    expect(detail).toContain(':log-attempts="logAttempts" :logs-href="logsHref"')
    expect(detail).toMatch(/function initializeRelatedData\(\): void[\s\S]*?void loadLogList\(\)\.catch\(\(\) => undefined\)/)
    expect(detail).toMatch(/async function reloadSilently\(\)[\s\S]*?await loadLogList\(\)/)
    expect(liveHandlers(detail)).toContain('if (event.jobId === jobId && !logAttempts.value.includes(event.leaseEpoch)) liveReload.trigger()')
  })

  test('a COMPLETED PLAN offers Dispatch run pre-filled with repo, feature and resultBranch (#205)', () => {
    expect(detail).toContain('showDispatchRun')
    expect(detail).toContain('viewer.value.canDispatch')
    expect(detail).toContain("job.value.command === 'PLAN' && job.value.state === 'COMPLETED'")
    expect(detail).toContain('job.value.resultBranch !== null')
    expect(detail).toContain('data-testid="fleet-job-dispatch-run"')
    expect(detail).toContain("t('fleet.jobs.actions.dispatchRun')")
    expect(detail).toContain("query: { command: 'RUN', repoId: current.repoId, feature: current.feature, ref: current.resultBranch, ...(tickets ? { tickets } : {}) }")
  })

  test('S2b: the cost and quality section reloads with every live reload (D396)', () => {
    expect(detail).toContain("import FleetJobAnalytics from '~/components/fleet/JobAnalytics.vue'")
    expect(detail).toContain('<FleetJobAnalytics :slug="slug" :job-id="jobId" :reload-key="analyticsReload" />')
    expect(reloadSilentlyBody(detail)).toContain('analyticsReload.value += 1')
  })

  test('C9: the hand-off carries the PLAN job tickets', () => {
    expect(detail).toContain("import { ticketsQueryValue } from '~/lib/fleet-ticket-links'")
    expect(detail).toContain('const tickets = ticketsQueryValue(current.tickets)')
  })

  test('C9: a Tickets row lists the linked tickets with status, linking to each ticket', () => {
    expect(detail).toContain("import { STATUS_DOT, TICKET_CHIP_CLASS, TICKET_DOT_CLASS } from '~/lib/ticket-chips'")
    expect(detail).toMatch(/<div v-if="job\.tickets && job\.tickets\.length > 0"[^>]*data-testid="fleet-job-tickets"/)
    expect(detail).toContain(':to="`/${slug}/tickets/${linked.ref}`"')
    expect(detail).toContain('data-testid="fleet-job-ticket"')
    expect(detail).toContain("t(`tickets.status.${linked.status}`)")
    expect(detail).toContain("t('fleet.jobs.detail.tickets')")
  })

  test('C9: cancel and requeue render the job from the response, which now carries tickets (Task 1)', () => {
    // B1: the response is applied as-is (tickets, state) but through preserveJobLabels, because the
    // cancel/requeue routes send requesterName and threadTitle as null.
    // US-001: a gated cancellation answers the approval summary instead, so the job is applied only
    // after that answer has been told apart from the returned job.
    expect(detail).toContain('const answer = await jobsApi.cancel(jobId)')
    expect(detail).toContain("if (pendingApproval(answer, 'fleet.job.cancel'))")
    expect(detail).toContain('applyJobResponse(answer)')
    expect(detail).toContain('applyJobResponse(result.job)')
    expect(detail).toContain('job.value = preserveJobLabels(next, job.value)')
  })
})

describe('config jobs (S3 §6)', () => {
  test('the page swaps nax-only sections for the config panel', () => {
    expect(detail).toContain("import ConfigJobPanel from '~/components/fleet/config/ConfigJobPanel.vue'")
    expect(detail).toContain('const configJob = computed(() => job.value !== null && isConfigJob(job.value))')
    expect(detail).toContain('<ConfigJobPanel v-if="configJob" :job="job" :slug="slug" :can-work="canEditConfig" @regenerate="regenOpen = true" />')
    expect(detail).toContain('<FleetJobProgress v-if="!configJob" :job="job" />')
    expect(detail).toContain('<FleetJobPipeline v-if="!configJob" :job="job" />')
    expect(detail).toContain('<TabsTrigger v-if="!configJob" value="analytics">')
    expect(detail).toMatch(/<TabsContent v-if="!configJob" value="analytics"[^>]*>\s*<FleetJobAnalytics /)
    expect(detail).toMatch(/const showBundle = computed\(\(\) => job\.value !== null && !configJob\.value && mayHaveBundle\(job\.value\.state\)\)/)
  })

  test('regenerate submits for the job repo and opens the new job', () => {
    expect(detail).toContain('configApi.submitRegenerate(current.repoId, body)')
    expect(detail).toContain('await navigateTo(`/${slug}/fleet/jobs/${created.job.id}`)')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// P3b US-007 — the job page's approvals on the approval engine
// ─────────────────────────────────────────────────────────────────────────────

const g = globalThis as Record<string, unknown>

export const jobFixture = (over: Partial<FleetJobDto> = {}): FleetJobDto => ({
  fixReady: null,
  id: 'j1',
  projectId: 'p1',
  repoId: 'r1',
  ref: 'main',
  command: 'RUN',
  feature: 'login',
  planFrom: null,
  profiles: [],
  maxCostUsd: '5.0000',
  bashMode: 'approve',
  approvalTimeoutSec: 600,
  pendingApprovals: 0,
  attentionDismissedAt: null,
  attentionDismissedByName: null,
  selectorLabels: [],
  pinnedRunnerId: null,
  runnerId: null,
  leaseEpoch: 1,
  state: 'RUNNING',
  stateReason: null,
  requestedById: 'u1',
  requesterName: null,
  threadTitle: null,
  queuedAt: '2026-10-01T00:00:00.000Z',
  assignedAt: null,
  startedAt: null,
  finishedAt: null,
  cancelRequestedAt: null,
  naxRunId: null,
  naxLogRunId: null,
  naxCostRunId: null,
  progress: null,
  currentStoryId: null,
  currentPhase: null,
  costSpentUsd: '0.0000',
  lastHeartbeatAt: null,
  finishResult: null,
  escalationReason: null,
  exitCode: null,
  resultBranch: null,
  resultSha: null,
  resultPrUrl: null,
  wipPush: null,
  stories: null,
  storiesTruncated: false,
  postRun: null,
  scheduleId: null,
  coalescedCount: 0,
  tickets: null,
  configEdit: null,
  workflow: null,
  ...over,
} as FleetJobDto)

const request = (id: string, over: Partial<ApprovalRequestSummary> = {}): ApprovalRequestSummary => ({
  id,
  permissionKey: 'fleet.job.shell.escalate',
  projectId: 'p1',
  actorType: 'AGENT',
  actorId: 'runner-1',
  onBehalfOfType: null,
  onBehalfOfId: null,
  origin: 'fleet',
  redeem: false,
  requiredMode: 'human',
  status: 'pending',
  satisfiedBy: null,
  approverType: null,
  approverId: null,
  expiresAt: '2026-10-03T10:10:00.000Z',
  decidedAt: null,
  settledAt: null,
  createdAt: '2026-10-03T10:00:00.000Z',
  ...over,
})

const COMMAND = 'git push --force origin HEAD'

const bashDetail = (summary: ApprovalRequestSummary): ApprovalRequestDetail => ({
  ...summary,
  input: {
    payload: {
      command: COMMAND, commandTruncated: false, maskedCount: 0, root: '/w', stage: 'execution',
      storyId: null, featureName: 'login', reason: 'r', options: ['allow', 'deny'],
    },
  },
  result: null,
  details: { jobId: 'j1' },
  decisions: [],
})

const approvalsPage = (records: ApprovalRequestSummary[]) => ({
  total: records.length, current: 1, size: 100, hasNext: false, hasPrev: false, records,
})

const inert = (name: string) => defineComponent({ name, setup: () => () => null })

export interface EnginePageOver {
  job?: FleetJobDto
  records: ApprovalRequestSummary[]
  /** Request ids whose detail read fails. */
  failing?: readonly string[]
  optionsSettled?: boolean
  optionsSettledRef?: { value: boolean }
  optionsLoad?: () => Promise<void>
  resolvedRepoName?: string
  /** Project permission keys the page's gates read; the cancel and requeue buttons need theirs. */
  permissions?: readonly string[]
  /**
   * The cancel route's answer: the same job with `requesterName`/`threadTitle` null, as the API sends it,
   * or — US-001 — the `ApprovalRequestSummary` a gated cancellation answers with instead.
   */
  cancelResponse?: () => Promise<FleetJobDto | ApprovalRequestSummary>
  /** The requeue route's answer, same null labels. */
  requeueResponse?: () => Promise<DispatchResultDto>
  /**
   * US-009: the dismiss route's answer — the job carrying `attentionDismissedAt` (and the dismisser's
   * name), or the `ApprovalRequestSummary` a gated dismissal answers with instead.
   */
  dismissResponse?: () => Promise<FleetJobDto | ApprovalRequestSummary>
  /** US-009: the undismiss route's answer — the job with `attentionDismissedAt` null, or a pending summary. */
  undismissResponse?: () => Promise<FleetJobDto | ApprovalRequestSummary>
  /** The toast recorder the page under test reports to; defaults to a fresh one. */
  toasts?: ToastRecorder
  /**
   * US-005: the answers the page's `jobsApi.get` gives, in order — the mount's own load takes the
   * first, each live reload takes the next, and the last repeats. An entry that is a function runs on
   * that read, so a test can hold an answer back or reject it.
   */
  jobAnswers?: readonly (FleetJobDto | (() => Promise<FleetJobDto>))[]
}

/**
 * Mounts the real job page. `useFleetJobs` and the presentation components are doubled, but the page
 * runs the real `useApprovalInbox`, so the engine request and the rows it renders are the ones under test.
 */
export function mountEnginePage(over: EnginePageOver) {
  const job = over.job ?? jobFixture()
  const toasts = over.toasts ?? toastRecorder()
  const get = jest.fn(async (path: string) => {
    if (path === '/approvals') return approvalsPage(over.records)
    const id = path.slice('/approvals/'.length)
    if (over.failing?.includes(id) === true) throw new Error('down')
    const summary = over.records.find((record) => record.id === id)
    return summary === undefined ? bashDetail(request(id)) : bashDetail(summary)
  })
  g.useApi = () => ({ $api: { get } })
  // US-005: the page's held requests come from the real store, and this mount owns that one instance
  // — the page and the spec read and write the same holds, and no hold leaks into another mount.
  const heldRequests = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
  const held = (key: string): HeldRequest | null =>
    (heldRequests.useHeldRequests as () => { held: (k: string) => HeldRequest | null })().held(key)
  let jobReads = 0
  const nextJob = (): FleetJobDto | Promise<FleetJobDto> => {
    const answers = over.jobAnswers
    if (answers === undefined || answers.length === 0) return job
    const answer = answers[Math.min(jobReads, answers.length - 1)]
    jobReads += 1
    return typeof answer === 'function' ? answer() : answer
  }
  let live: ProjectEventHandlers | null = null
  const app = mountSfc(webFile('pages', '[project]', 'fleet', 'jobs', '[id]', 'index.vue'), {
    components: {
      ...uiStubs,
      PageHeader: defineComponent({
        props: { title: String, subtitle: String },
        // The page's action buttons (Requeue, Cancel, …) live in the header's #actions slot, so the
        // stub renders it: a mutation test clicks the real button, not a hand-written handler.
        setup(props: { title?: string; subtitle?: string }, { slots }: { slots: Record<string, (() => unknown) | undefined> }) {
          return () => {
            const actions = slots.actions?.()
            return h('x-page-header', {
              'data-stub': 'page-header',
              title: props.title,
              subtitle: props.subtitle,
            }, (Array.isArray(actions) ? actions : []) as Vue.VNodeChild[])
          }
        },
      }),
      FleetBudgetBanner: defineComponent({
        name: 'StubFleetBudgetBanner',
        props: { slug: String, repoName: Function },
        setup: () => () => h('x-stub-stub', { 'data-stub': 'fleet-budget-banner' }),
      }),
    },
    alias: {
      '~/composables/useApi': apiModule,
      '~/composables/useHeldRequests': heldRequests,
      '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: ref(new Date('2026-10-03T10:05:00.000Z')) }) },
      '~/components/fleet/FleetJobProgress.vue': { __esModule: true, default: inert('StubJobProgress') },
      '~/components/fleet/FleetJobStateBadge.vue': { __esModule: true, default: inert('StubStateBadge') },
      '~/components/fleet/FleetJobTimeline.vue': { __esModule: true, default: inert('StubJobTimeline') },
      '~/components/fleet/FleetJobWorkflow.vue': { __esModule: true, default: inert('StubJobWorkflow') },
      '~/components/fleet/FleetPlacementResult.vue': { __esModule: true, default: inert('StubPlacementResult') },
      '~/components/fleet/JobAnalytics.vue': { __esModule: true, default: inert('StubJobAnalytics') },
      '~/components/fleet/story-graph/FleetJobPipeline.vue': { __esModule: true, default: inert('StubJobPipeline') },
      '~/components/fleet/config/ConfigJobPanel.vue': { __esModule: true, default: inert('StubConfigJobPanel') },
      '~/components/fleet/config/ConfigPrDialog.vue': { __esModule: true, default: inert('StubConfigPrDialog') },
    },
    globals: {
      ref, computed, watch, nextTick,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      definePageMeta: () => undefined,
      useRoute: () => ({ params: { project: 'koda', id: job.id } }),
      useI18n: () => enI18n(),
      useAppToast: () => toasts,
      useApi: () => ({ $api: { get } }),
      useAuth: () => ({ user: ref({ id: 'u2' }) }),
      useProjectPermissions: () => projectPermissionsStub(over.permissions ?? []),
      navigateTo: jest.fn(async () => undefined),
      useFleetJobs: () => ({
        get: jest.fn(async () => await nextJob()),
        events: jest.fn(async () => ({ records: [], total: 0, current: 1, size: 50, hasNext: false, hasPrev: false })),
        cancel: over.cancelResponse ?? jest.fn(), requeue: over.requeueResponse ?? jest.fn(), downloadBundle: jest.fn(),
        dismiss: over.dismissResponse ?? jest.fn(), undismiss: over.undismissResponse ?? jest.fn(),
      }),
      useFleetDispatchOptions: () => ({
        settled: over.optionsSettledRef ?? ref(over.optionsSettled ?? true),
        load: over.optionsLoad ?? jest.fn(async () => undefined),
        repoName: (id: string) => over.resolvedRepoName ?? id,
        runnerName: (id: string | null) => id,
      }),
      useProjectMemberNames: () => ({ load: jest.fn(async () => undefined), nameOf: () => null }),
      useFleetRepoConfig: () => ({ submitRegenerate: jest.fn() }),
      useFleetJobLogs: () => ({ list: jest.fn(async () => ({ attempts: [] })) }),
      useProjectEvents: (_slug: string, handlers: ProjectEventHandlers) => { live = handlers },
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await nextTick()
    }
  }
  return { app, get, settle, toasts, live: () => live, held, byId: (id: string) => app.find(`[data-testid="${id}"]`) }
}

afterEach(() => { delete g.useApi; jest.useRealTimers() })

/**
 * The first mount of the real page compiles it and every module it imports, which is slow on a
 * loaded machine (this suite runs beside the other packages' suites). The warm-up pays that cost in
 * a hook with its own budget, so no test's own budget carries it — and the hook runs in every file
 * that imports this one, because the import registers it there too.
 */
beforeAll(async () => {
  const warm = mountEnginePage({ records: [] })
  await warm.settle()
  warm.app.unmount()
}, 60_000)

describe('job detail option-name loading', () => {
  test('an options rejection settles the page and displays the raw assigned runner id', async () => {
    const settled = ref(false)
    const rejectLoad = jest.fn(async () => {
      settled.value = true
      throw new Error('options unavailable')
    })
    const m = mountEnginePage({ job: jobFixture({ runnerId: 'runner-rejected' }), records: [], optionsSettled: false, optionsLoad: rejectLoad, optionsSettledRef: settled })
    await m.settle()
    expect(rejectLoad).toHaveBeenCalledTimes(1)
    expect(settled.value).toBe(true)
    const runner = m.byId('fleet-job-runner')[0]
    expect(runner && m.app.textOf(runner)).toBe('runner-rejected')
    m.app.unmount()
  })
  test('uses common loading for unresolved repo and assigned runner names', async () => {
    const m = mountEnginePage({ job: jobFixture({ repoId: 'repo-raw', runnerId: 'runner-raw' }), records: [], optionsSettled: false })
    await m.settle()
    const header = m.app.one('x-page-header')
    expect(header?.props.subtitle).toContain('Loading...')
    expect(header?.props.subtitle).not.toContain('repo-raw')
    const runner = m.byId('fleet-job-runner')[0]
    expect(runner && m.app.textOf(runner)).toBe('Loading...')
    m.app.unmount()
  })

  test('keeps unassigned immediate and shows resolved repo names after settlement', async () => {
    const unassigned = mountEnginePage({ job: jobFixture({ runnerId: null }), records: [], optionsSettled: false })
    await unassigned.settle()
    const runner = unassigned.byId('fleet-job-runner')[0]
    expect(runner && unassigned.app.textOf(runner)).toBe('Not assigned')
    unassigned.app.unmount()

    const resolved = mountEnginePage({ job: jobFixture({ repoId: 'repo-raw' }), records: [], resolvedRepoName: 'nathapp-io/koda-fleet-sandbox' })
    await resolved.settle()
    expect(resolved.app.one('x-page-header')?.props.subtitle).toContain('nathapp-io/koda-fleet-sandbox')
    resolved.app.unmount()

    const failedOptions = mountEnginePage({ job: jobFixture({ repoId: 'repo-failed', runnerId: 'runner-failed' }), records: [], optionsSettled: true })
    await failedOptions.settle()
    expect(failedOptions.app.one('x-page-header')?.props.subtitle).toContain('repo-failed')
    const fallbackRunner = failedOptions.byId('fleet-job-runner')[0]
    expect(fallbackRunner && failedOptions.app.textOf(fallbackRunner)).toBe('runner-failed')
    failedOptions.app.unmount()
  })
})

describe('review and config job headers', () => {
  test('AC-3: a CRASHED THREAD job does not offer Requeue to a permission holder', async () => {
    const m = mountEnginePage({
      job: jobFixture({ command: 'THREAD', state: 'CRASHED' }),
      records: [],
      permissions: ['fleet.job.requeue'],
    })
    await m.settle()
    expect(m.byId('fleet-job-requeue')).toHaveLength(0)
    m.app.unmount()
  })

  test('assigned rule override summary includes count, mode and short sha', async () => {
    const m = mountEnginePage({ job: jobFixture({ ruleOverride: { sha256: '12345678' + 'a'.repeat(56), ruleFiles: 3, rulesMode: 'replace', contextMode: 'append' } }), records: [] })
    await m.settle()
    const summary = m.byId('fleet-job-rule-override')
    expect(summary).toHaveLength(1)
    const rendered = summary[0]
    expect(rendered).toBeDefined()
    if (!rendered) throw new Error('rule override summary missing')
    expect(m.app.textOf(rendered)).toContain('3 files')
    expect(m.app.textOf(rendered)).toContain('replace')
    expect(m.app.textOf(rendered)).toContain('12345678')
    m.app.unmount()
  })
  test('FIX header shows PR #42', async () => {
    const fix = mountEnginePage({ job: jobFixture({ command: 'FIX', feature: 'review-pr-42' }), records: [] })
    await fix.settle()
    expect(fix.app.one('[data-stub="page-header"]')?.props.title).toBe('PR #42')
    fix.app.unmount()
  })

  test('AC-3: a THREAD job shows its title in PageHeader and its API requester', async () => {
    const thread = mountEnginePage({
      job: jobFixture({ command: 'THREAD', feature: 'thread-cm1', threadTitle: 'Fix login flow', requesterName: 'codex-bot' }),
      records: [],
    })
    await thread.settle()
    expect(thread.app.one('[data-stub="page-header"]')?.props.title).toBe('Fix login flow')
    expect(thread.app.text()).toContain('codex-bot')
    expect(thread.app.text()).not.toContain('thread-cm1')
    thread.app.unmount()
  })

  test('AC-1: links the thread row to the project thread when threadId is present', async () => {
    const m = mountEnginePage({ job: jobFixture({ threadTitle: 'Fix login flow', threadId: 't1' }), records: [] })
    await m.settle()
    expect(m.byId('fleet-job-thread')).toHaveLength(1)
    expect(m.app.find('[data-stub="nuxt-link"]').some(link => link.props.to === '/koda/threads/t1')).toBe(true)
    m.app.unmount()
  })

  test('AC-2: renders the thread title as plain text when threadId is null', async () => {
    const m = mountEnginePage({ job: jobFixture({ threadTitle: 'Fix login flow', threadId: null }), records: [] })
    await m.settle()
    const row = m.byId('fleet-job-thread')[0]
    expect(row).toBeDefined()
    expect(m.app.find('[data-stub="nuxt-link"]').some(link => link.props.to === '/koda/threads/t1')).toBe(false)
    expect(row && m.app.textOf(row)).toContain('Fix login flow')
    m.app.unmount()
  })

  // B2: a THREAD job is titled by its thread, so the title repeats the page title — the row used to be
  // hidden by that repetition even when the job carried a threadId, leaving the thread unreachable.
  test('AC-1: a THREAD job still links its thread although its title already names it', async () => {
    const m = mountEnginePage({
      job: jobFixture({ command: 'THREAD', feature: 'thread-t1', threadTitle: 'Fix login flow', threadId: 't1' }),
      records: [],
    })
    await m.settle()
    expect(m.app.one('[data-stub="page-header"]')?.props.title).toBe('Fix login flow')
    const row = m.byId('fleet-job-thread')[0]
    expect(row).toBeDefined()
    expect(row && m.app.textOf(row)).toContain('Fix login flow')
    expect(m.app.find('[data-stub="nuxt-link"]').some(link => link.props.to === '/koda/threads/t1')).toBe(true)
    m.app.unmount()
  })

  test('AC-2: a THREAD job with no threadId keeps the row hidden, since the title already carries the name', async () => {
    const m = mountEnginePage({
      job: jobFixture({ command: 'THREAD', feature: 'thread-t1', threadTitle: 'Fix login flow', threadId: null }),
      records: [],
    })
    await m.settle()
    expect(m.byId('fleet-job-thread')).toHaveLength(0)
    m.app.unmount()
  })

  test('REVIEW header shows PR #42 and config header keeps the translated nax config label', async () => {
    const review = mountEnginePage({ job: jobFixture({ command: 'REVIEW', feature: 'review-pr-42' }), records: [] })
    await review.settle()
    expect(review.app.one('[data-stub="page-header"]')?.props.title).toBe('PR #42')
    review.app.unmount()

    const config = mountEnginePage({ job: jobFixture({ command: 'CONFIG_EDIT', feature: 'nax-config' }), records: [] })
    await config.settle()
    expect(config.app.one('[data-stub="page-header"]')?.props.title).toBe('nax config')
    config.app.unmount()
  })
})

describe('B1: a mutation response keeps the display labels it cannot carry', () => {
  // The cancel and requeue routes answer with the same job and `requesterName`/`threadTitle` null
  // (spec, Out of Scope): the page must keep the labels it already resolved, with no live refetch.
  test('a cancel keeps the THREAD title and the agent requester', async () => {
    const thread = jobFixture({ command: 'THREAD', feature: 'thread-cm1', state: 'RUNNING', threadTitle: 'Fix login flow', requesterName: 'codex-bot' })
    const cancelResponse = jest.fn(async () => jobFixture({ ...thread, state: 'CANCELLED', threadTitle: null, requesterName: null }))
    const m = mountEnginePage({ job: thread, records: [], permissions: ['fleet.job.cancel'], cancelResponse })
    await m.settle()
    expect(m.app.one('[data-stub="page-header"]')?.props.title).toBe('Fix login flow')
    expect(m.app.text()).toContain('codex-bot')

    await (m.byId('fleet-job-cancel-confirm')[0].props.onClick as () => Promise<void>)()
    await m.settle()

    expect(cancelResponse).toHaveBeenCalledTimes(1)
    // The response is applied…
    expect(m.byId('fleet-job-cancel')).toHaveLength(0)
    // …and the labels it dropped are still on screen.
    expect(m.app.one('[data-stub="page-header"]')?.props.title).toBe('Fix login flow')
    expect(m.app.text()).toContain('codex-bot')
    expect(m.app.text()).not.toContain('Former member')
    m.app.unmount()
  })

  test('a requeue keeps the requester name', async () => {
    const failed = jobFixture({ state: 'FAILED', requesterName: 'codex-bot' })
    const requeueResponse = jest.fn(async (): Promise<DispatchResultDto> => ({
      job: jobFixture({ ...failed, state: 'QUEUED', requesterName: null, threadTitle: null }),
      placement: { assigned: false, runnerId: null, misfits: [] },
    }))
    const m = mountEnginePage({ job: failed, records: [], permissions: ['fleet.job.requeue'], requeueResponse })
    await m.settle()
    expect(m.byId('fleet-job-requeue')).toHaveLength(1)

    await (m.byId('fleet-job-requeue')[0].props.onClick as () => Promise<void>)()
    await m.settle()

    expect(requeueResponse).toHaveBeenCalledTimes(1)
    // The response is applied (QUEUED is not requeueable)…
    expect(m.byId('fleet-job-requeue')).toHaveLength(0)
    // …and the requester the response nulled is still shown.
    expect(m.app.text()).toContain('codex-bot')
    expect(m.app.text()).not.toContain('Former member')
    m.app.unmount()
  })
})

describe('FIX outcomes', () => {
  test('AC-1: a ready FIX shows the translated ready result with reply counts', async () => {
    const m = mountEnginePage({ job: jobFixture({ command: 'FIX', fixReady: { markedReady: true, replied: 2, resolved: 1 } }), records: [] })
    await m.settle()
    expect(m.byId('fleet-job-fix-ready')).toHaveLength(1)
    expect(m.app.textOf(m.byId('fleet-job-fix-ready')[0])).toContain('PR marked ready')
    expect(m.app.textOf(m.byId('fleet-job-fix-ready')[0])).toContain('2 replies')
    expect(m.app.textOf(m.byId('fleet-job-fix-ready')[0])).toContain('1 resolved')
    m.app.unmount()
  })

  test('AC-2: a held FIX shows the translated result and runner reason as text', async () => {
    const m = mountEnginePage({ job: jobFixture({ command: 'FIX', fixReady: { markedReady: false, readyHeld: 'CI failure: check:e2e' } }), records: [] })
    await m.settle()
    expect(m.byId('fleet-job-fix-ready')).toHaveLength(1)
    expect(m.app.textOf(m.byId('fleet-job-fix-ready')[0])).toContain('PR not ready: CI failure: check:e2e')
    m.app.unmount()
  })

  test('a held FIX with no runner reason reads "PR not ready" without a dangling colon', async () => {
    const m = mountEnginePage({ job: jobFixture({ command: 'FIX', fixReady: { markedReady: false } }), records: [] })
    await m.settle()
    expect(m.app.textOf(m.byId('fleet-job-fix-ready')[0]).trim()).toBe('PR not ready')
    m.app.unmount()
  })

  test('AC-3: a FIX with no ready result renders no ready line', async () => {
    const m = mountEnginePage({ job: jobFixture({ command: 'FIX', fixReady: null }), records: [] })
    await m.settle()
    expect(m.byId('fleet-job-fix-ready')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-4: a RUN does not show a ready result even when one is present', async () => {
    const m = mountEnginePage({ job: jobFixture({ command: 'RUN', fixReady: { markedReady: true, replied: 2, resolved: 1 } }), records: [] })
    await m.settle()
    expect(m.byId('fleet-job-fix-ready')).toHaveLength(0)
    m.app.unmount()
  })

  test.each([['pushed', 'Fix pushed'], ['nothing', 'Nothing to fix']] as const)('AC-7: null fixReady preserves %s outcome text', async (outcome, label) => {
    const m = mountEnginePage({ job: jobFixture({ command: 'FIX', fixOutcome: outcome, fixReady: null }), records: [] })
    await m.settle()
    expect(m.app.text()).toContain(label)
    m.app.unmount()
  })

  test.each([
    ['pushed', 'Fix pushed'],
    ['nothing', 'Nothing to fix'],
  ] as const)('a completed FIX with outcome %s shows its localized label', async (outcome, label) => {
    const m = mountEnginePage({ job: jobFixture({ command: 'FIX', state: 'COMPLETED', fixOutcome: outcome, feature: 'review-pr-42' }), records: [] })
    await m.settle()
    expect(m.app.text()).toContain(label)
    m.app.unmount()
  })

  test.each([null, undefined])('a FIX without an outcome (%s) shows no outcome label', async (fixOutcome) => {
    const m = mountEnginePage({ job: jobFixture({ command: 'FIX', fixOutcome, feature: 'review-pr-42' }), records: [] })
    await m.settle()
    expect(m.byId('fleet-job-fix-outcome')).toHaveLength(0)
    expect(m.app.text()).not.toContain('Fix pushed')
    expect(m.app.text()).not.toContain('Nothing to fix')
    m.app.unmount()
  })

  test('a RUN job does not show a fix outcome label', async () => {
    const m = mountEnginePage({ job: jobFixture({ command: 'RUN', fixOutcome: 'pushed' }), records: [] })
    await m.settle()
    expect(m.app.text()).not.toContain('Fix pushed')
    expect(m.app.text()).not.toContain('Nothing to fix')
    m.app.unmount()
  })
})

describe('job page approvals on the engine (P3b US-007)', () => {
  test('AC-1: the page asks the engine for this job\'s requests in one page of 100', async () => {
    const m = mountEnginePage({ records: [request('r1')] })
    await m.settle()

    expect(m.get).toHaveBeenCalledWith('/approvals', { query: { jobId: 'j1', size: '100' } })
    m.app.unmount()
  })

  test('AC-4: an approval_request live event reloads the approvals after the 300 ms debounce', async () => {
    const m = mountEnginePage({ records: [request('r1')] })
    await m.settle()
    const lists = () => m.get.mock.calls.filter(([path]) => path === '/approvals').length
    expect(lists()).toBe(1)
    expect(m.live()?.onApprovalRequest).toBeDefined()

    jest.useFakeTimers()
    m.live()?.onApprovalRequest?.({
      id: 'e1', type: 'approval_request', projectId: 'p1', requestId: 'r1', status: 'pending', at: '2026-10-03T10:00:00.000Z',
    })
    jest.advanceTimersByTime(299)
    expect(lists()).toBe(1)
    jest.advanceTimersByTime(1)
    jest.useRealTimers()
    await m.settle()

    expect(lists()).toBe(2)
    m.app.unmount()
  })

  test('AC-7: the review callout opens the pending request that expires soonest', async () => {
    const m = mountEnginePage({
      job: jobFixture({ pendingApprovals: 2 }),
      records: [
        request('later', { expiresAt: '2026-10-03T11:00:00.000Z' }),
        request('sooner', { expiresAt: '2026-10-03T10:20:00.000Z' }),
      ],
    })
    await m.settle()

    expect(m.byId('fleet-job-approval-review')[0].props.to).toBe('/koda/approvals?id=sooner')
    // The section is bound the engine's rows, not the fleet DTO.
    expect(m.byId('fleet-job-approval-sooner')).toHaveLength(1)
    expect(m.byId('fleet-job-approval-later')).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-13: a failed detail read leaves that row on its raw key, the others keep their previews', async () => {
    const m = mountEnginePage({
      records: [
        request('a1', { expiresAt: '2026-10-03T10:20:00.000Z' }),
        request('a2', { expiresAt: '2026-10-03T10:30:00.000Z' }),
      ],
      failing: ['a2'],
    })
    await m.settle()

    const loaded = m.byId('fleet-job-approval-a1')[0]
    const failed = m.byId('fleet-job-approval-a2')[0]
    expect(m.app.textOf(loaded)).toContain(COMMAND)
    expect(m.app.textOf(failed)).toContain('fleet.job.shell.escalate')
    expect(m.app.textOf(failed)).not.toContain(COMMAND)
    m.app.unmount()
  })
})

/**
 * US-001: the cancel route is approval-gated, so it answers 202 with the `ApprovalRequestSummary` the
 * approval filter serializes instead of the job. Nothing was cancelled, so the page must keep the job it
 * shows, name the request and stay silent about a cancellation that did not happen.
 */
describe('US-001: a cancellation that waits for approval', () => {
  const REQUEST_ID = 'approval-fleet.job.cancel'
  const pendingCancel = (): ApprovalRequestSummary => request(REQUEST_ID, { permissionKey: 'fleet.job.cancel' })

  /** Opens the confirm dialog and submits it, the way the page's own buttons do. */
  async function confirmCancellation(m: ReturnType<typeof mountEnginePage>): Promise<void> {
    await (m.byId('fleet-job-cancel')[0].props.onClick as () => void)()
    await m.settle()
    await (m.byId('fleet-job-cancel-confirm')[0].props.onClick as () => Promise<void>)()
    await m.settle()
  }

  test('AC-2 and AC-6: pending feedback names the request id and no execution-success toast is shown', async () => {
    const toasts = toastRecorder()
    const cancelResponse = jest.fn(async () => pendingCancel())
    const m = mountEnginePage({
      job: jobFixture({ stateReason: 'runnerWorking' }),
      records: [],
      permissions: ['fleet.job.cancel'],
      cancelResponse,
      toasts,
    })
    await m.settle()

    await confirmCancellation(m)

    expect(cancelResponse).toHaveBeenCalledTimes(1)
    expect(toasts.successes).toHaveLength(1)
    expect(toasts.successes[0]).toContain(REQUEST_ID)
    // AC-6: the executed cancellation's success toast is not among them.
    expect(toasts.successes).not.toContain('Cancel requested')
    expect(toasts.errors).toEqual([])
    m.app.unmount()
  })

  test('AC-7: the page keeps rendering the original job', async () => {
    const m = mountEnginePage({
      job: jobFixture({ stateReason: 'runnerWorking' }),
      records: [],
      permissions: ['fleet.job.cancel'],
      cancelResponse: jest.fn(async () => pendingCancel()),
    })
    await m.settle()
    expect(m.app.text()).toContain('runnerWorking')

    await confirmCancellation(m)

    // The job the page held is still the one on screen, and still cancellable: the job view was not
    // replaced by the approval summary.
    expect(m.app.text()).toContain('runnerWorking')
    expect(m.byId('fleet-job-cancel')).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-12: an executed cancellation renders the returned job', async () => {
    const toasts = toastRecorder()
    const cancelled = jobFixture({ state: 'CANCELLED', cancelRequestedAt: '2026-11-25T00:00:00.000Z' })
    const m = mountEnginePage({
      job: jobFixture({ stateReason: 'runnerWorking' }),
      records: [],
      permissions: ['fleet.job.cancel'],
      cancelResponse: jest.fn(async () => cancelled),
      toasts,
    })
    await m.settle()
    expect(m.byId('fleet-job-cancel')).toHaveLength(1)

    await confirmCancellation(m)

    // The returned job is applied: CANCELLED is terminal, so its cancel control is gone, and the
    // executed answer keeps its own success toast.
    expect(m.byId('fleet-job-cancel')).toHaveLength(0)
    expect(toasts.successes).toEqual(['Cancel requested'])
    m.app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-005 — held cancel/retry on the full job page, and the newest live answer
// ─────────────────────────────────────────────────────────────────────────────

/** A promise the test settles when it likes, so two reads can be answered out of order. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('US-005: the job page holds pending actions and applies only the newest answer', () => {
  const REQUEUE_REQUEST = 'approval-fleet.job.requeue'
  const CANCEL_REQUEST = 'approval-fleet.job.cancel'

  type Page = ReturnType<typeof mountEnginePage>

  /** Runs the page's own debounced live reload, the way a live event does (300 ms later). */
  async function liveReload(m: Page): Promise<void> {
    jest.useFakeTimers()
    m.live()?.onResync?.()
    jest.advanceTimersByTime(300)
    jest.useRealTimers()
    await m.settle()
  }

  const clickRequeue = async (m: Page): Promise<void> => {
    await (m.byId('fleet-job-requeue')[0].props.onClick as () => Promise<void>)()
    await m.settle()
  }

  /** Opens the cancel confirmation and submits it, the way the page's own buttons do. */
  async function confirmCancellation(m: Page): Promise<void> {
    await (m.byId('fleet-job-cancel')[0].props.onClick as () => void)()
    await m.settle()
    await (m.byId('fleet-job-cancel-confirm')[0].props.onClick as () => Promise<void>)()
    await m.settle()
  }

  const pendingRequeue = async (): Promise<DispatchResultDto> =>
    request(REQUEUE_REQUEST, { permissionKey: 'fleet.job.requeue' }) as unknown as DispatchResultDto

  test('AC-1: a pending retry is named, toasts no error and leaves the job on screen', async () => {
    const toasts = toastRecorder()
    const failed = jobFixture({ state: 'FAILED', stateReason: 'runnerFailed' })
    const requeueResponse = jest.fn(pendingRequeue)
    const m = mountEnginePage({
      job: failed, records: [], permissions: ['fleet.job.requeue'], requeueResponse, toasts,
    })
    await m.settle()

    await clickRequeue(m)

    expect(requeueResponse).toHaveBeenCalledTimes(1)
    expect(toasts.errors).toEqual([])
    expect(toasts.successes).toEqual([`Retry pending approval: ${REQUEUE_REQUEST}`])
    expect(toasts.successes).not.toContain('Job requeued')
    // The job the page showed is still the one on screen: the summary never reached the job ref.
    expect(m.app.text()).toContain('runnerFailed')
    m.app.unmount()
  })

  test('AC-2: after the pending retry Retry is disabled with an inbox notice; a settled re-read releases it', async () => {
    const failed = jobFixture({ state: 'FAILED', stateReason: 'runnerFailed' })
    const rejected = request(REQUEUE_REQUEST, { permissionKey: 'fleet.job.requeue', status: 'rejected' })
    const m = mountEnginePage({
      job: failed,
      records: [rejected],
      permissions: ['fleet.job.requeue'],
      requeueResponse: jest.fn(pendingRequeue),
      jobAnswers: [failed],
    })
    await m.settle()
    expect(m.byId('fleet-job-requeue')[0].props.disabled).toBeFalsy()

    await clickRequeue(m)

    // Retry is held, and the page names the request with a link into the inbox.
    expect(m.byId('fleet-job-requeue')[0].props.disabled).toBe(true)
    const notice = m.byId('fleet-job-requeue-pending-approval')[0]
    expect(notice).toBeDefined()
    expect(m.app.textOf(notice)).toContain(`Retry pending approval: ${REQUEUE_REQUEST}`)
    expect(m.app.find('[data-stub="nuxt-link"]').some(link => link.props.to === `/koda/approvals?id=${REQUEUE_REQUEST}`)).toBe(true)

    // The live re-read answers with the approval request rejected: the retry is offered again.
    await liveReload(m)

    expect(m.byId('fleet-job-requeue')[0].props.disabled).toBeFalsy()
    expect(m.byId('fleet-job-requeue-pending-approval')).toHaveLength(0)
    expect(m.held(`fleet.job.requeue:j1`)).toBeNull()
    m.app.unmount()
  })

  test('AC-3: a pending cancel disables Cancel and shows a notice linking to its request', async () => {
    const toasts = toastRecorder()
    const cancelResponse = jest.fn(async () => request(CANCEL_REQUEST, { permissionKey: 'fleet.job.cancel' }))
    const m = mountEnginePage({
      job: jobFixture({ state: 'RUNNING', stateReason: 'runnerWorking' }),
      records: [],
      permissions: ['fleet.job.cancel'],
      cancelResponse,
      toasts,
    })
    await m.settle()

    await confirmCancellation(m)

    expect(cancelResponse).toHaveBeenCalledTimes(1)
    expect(m.byId('fleet-job-cancel')[0].props.disabled).toBe(true)
    const notice = m.byId('fleet-job-cancel-pending-approval')[0]
    expect(notice).toBeDefined()
    expect(m.app.textOf(notice)).toContain(`Cancel pending approval: ${CANCEL_REQUEST}`)
    expect(m.app.find('[data-stub="nuxt-link"]').some(link => link.props.to === `/koda/approvals?id=${CANCEL_REQUEST}`)).toBe(true)
    m.app.unmount()
  })

  test('AC-4: an older RUNNING answer cannot replace a newer FAILED one, and Cancel stays gone', async () => {
    const running = jobFixture({ state: 'RUNNING', stateReason: 'runnerWorking' })
    const failed = jobFixture({ state: 'FAILED', stateReason: 'runnerFailed' })
    const older = deferred<FleetJobDto>()
    const m = mountEnginePage({
      job: running,
      records: [],
      permissions: ['fleet.job.cancel'],
      jobAnswers: [running, () => older.promise, failed],
    })
    await m.settle()
    expect(m.byId('fleet-job-cancel')).toHaveLength(1)

    // A live reload starts and hangs; a newer one answers FAILED first.
    await liveReload(m)
    await liveReload(m)
    expect(m.app.text()).toContain('runnerFailed')

    older.resolve(running)
    await m.settle()

    expect(m.app.text()).toContain('runnerFailed')
    expect(m.app.text()).not.toContain('runnerWorking')
    expect(m.byId('fleet-job-cancel')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-5: confirming Cancel after the job turned terminal makes no request', async () => {
    const running = jobFixture({ state: 'RUNNING', stateReason: 'runnerWorking' })
    const failed = jobFixture({ state: 'FAILED', stateReason: 'runnerFailed' })
    const cancelResponse = jest.fn(async () => running)
    const m = mountEnginePage({
      job: running,
      records: [],
      permissions: ['fleet.job.cancel'],
      cancelResponse,
      jobAnswers: [running, failed],
    })
    await m.settle()

    // The confirmation is open when a live answer ends the job.
    await (m.byId('fleet-job-cancel')[0].props.onClick as () => void)()
    await m.settle()
    await liveReload(m)
    expect(m.app.text()).toContain('runnerFailed')

    await (m.byId('fleet-job-cancel-confirm')[0].props.onClick as () => Promise<void>)()
    await m.settle()

    expect(cancelResponse).not.toHaveBeenCalled()
    expect(m.toasts.errors).toEqual([])
    m.app.unmount()
  })

  test('AC-12: a rejected cancel write toasts extractApiError and holds nothing', async () => {
    const err = new Error('Cancel refused')
    const cancelResponse = jest.fn(async () => { throw err })
    const m = mountEnginePage({
      job: jobFixture({ state: 'RUNNING', stateReason: 'runnerWorking' }),
      records: [],
      permissions: ['fleet.job.cancel'],
      cancelResponse,
    })
    await m.settle()

    await confirmCancellation(m)

    expect(m.toasts.errors).toEqual([apiModule.extractApiError(err)])
    expect(m.held(`fleet.job.cancel:j1`)).toBeNull()
    m.app.unmount()
  })

  test('AC-12: a rejected requeue write toasts extractApiError and holds nothing', async () => {
    const err = new Error('Requeue refused')
    const requeueResponse = jest.fn(async (): Promise<DispatchResultDto> => { throw err })
    const m = mountEnginePage({
      job: jobFixture({ state: 'FAILED', stateReason: 'runnerFailed' }),
      records: [],
      permissions: ['fleet.job.requeue'],
      requeueResponse,
    })
    await m.settle()

    await clickRequeue(m)

    expect(m.toasts.errors).toEqual([apiModule.extractApiError(err)])
    expect(m.held(`fleet.job.requeue:j1`)).toBeNull()
    m.app.unmount()
  })

  test('AC-13: an older reload that rejects leaves the newer answer on screen', async () => {
    const first = jobFixture({ state: 'RUNNING', stateReason: 'firstAnswer' })
    const newer = jobFixture({ state: 'RUNNING', stateReason: 'newerAnswer' })
    const older = deferred<FleetJobDto>()
    const m = mountEnginePage({
      job: first,
      records: [],
      permissions: ['fleet.job.cancel'],
      jobAnswers: [first, () => older.promise, newer],
    })
    await m.settle()

    await liveReload(m)
    await liveReload(m)
    expect(m.app.text()).toContain('newerAnswer')

    older.reject(new Error('stale read'))
    await m.settle()

    expect(m.app.text()).toContain('newerAnswer')
    expect(m.toasts.errors).toEqual([])
    m.app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-009 — dismiss a failed job's failure, and undo that dismissal
// ─────────────────────────────────────────────────────────────────────────────

describe('US-009: dismiss and undo on the job page', () => {
  const DISMISS_KEY = 'fleet.job.dismiss'
  const DISMISS_REQUEST = 'approval-fleet.job.dismiss'
  const DISMISSED_AT = '2026-10-02T00:00:00.000Z'

  type Page = ReturnType<typeof mountEnginePage>

  /** The gated routes answer the approval request; both share the one permission key. */
  const pendingDismissAnswer = (): ApprovalRequestSummary => request(DISMISS_REQUEST, { permissionKey: DISMISS_KEY })

  const node = (m: Page, id: string) => {
    const found = m.byId(id)[0]
    if (found === undefined) throw new Error(`missing [data-testid="${id}"]`)
    return found
  }

  /** Clicks a page control the way the browser does, then settles the request and the re-render. */
  const click = async (m: Page, id: string): Promise<void> => {
    await (node(m, id).props.onClick as () => Promise<void>)()
    await m.settle()
  }

  /** Runs the page's own debounced live reload, the way a live event does (300 ms later). */
  const liveReload = async (m: Page): Promise<void> => {
    jest.useFakeTimers()
    m.live()?.onResync?.()
    jest.advanceTimersByTime(300)
    jest.useRealTimers()
    await m.settle()
  }

  const dismissedJob = (over: Partial<FleetJobDto> = {}): FleetJobDto =>
    jobFixture({ state: 'FAILED', attentionDismissedAt: DISMISSED_AT, attentionDismissedByName: 'Alice', ...over })

  test.each(['FAILED', 'ESCALATED', 'CRASHED'] as const)('AC-1: a %s job offers Dismiss to a viewer holding fleet.job.dismiss', async (state) => {
    const m = mountEnginePage({ job: jobFixture({ state }), records: [], permissions: [DISMISS_KEY] })
    await m.settle()

    expect(m.app.textOf(node(m, 'fleet-job-dismiss'))).toBe('Dismiss')
    m.app.unmount()
  })

  test('AC-2: no Dismiss is offered to a viewer without fleet.job.dismiss', async () => {
    const m = mountEnginePage({ job: jobFixture({ state: 'FAILED' }), records: [], permissions: ['fleet.job.cancel', 'fleet.job.requeue'] })
    await m.settle()

    expect(m.byId('fleet-job-dismiss')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-3: a COMPLETED job is offered no Dismiss even to a viewer holding the key', async () => {
    const m = mountEnginePage({ job: jobFixture({ state: 'COMPLETED' }), records: [], permissions: [DISMISS_KEY] })
    await m.settle()

    expect(m.byId('fleet-job-dismiss')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-4: a successful dismiss shows the note naming the dismisser from attentionDismissedByName', async () => {
    const failed = jobFixture({ state: 'FAILED' })
    const dismissResponse = jest.fn(async () => jobFixture({ ...failed, attentionDismissedAt: DISMISSED_AT, attentionDismissedByName: 'Alice' }))
    const m = mountEnginePage({ job: failed, records: [], permissions: [DISMISS_KEY], dismissResponse })
    await m.settle()
    expect(m.byId('fleet-job-dismissed')).toHaveLength(0)

    await click(m, 'fleet-job-dismiss')

    expect(dismissResponse).toHaveBeenCalledWith('j1')
    expect(m.app.textOf(node(m, 'fleet-job-dismissed-note'))).toBe('Dismissed by Alice')
    // The job is dismissed, so the Dismiss control is gone and Undo took its place.
    expect(m.byId('fleet-job-dismiss')).toHaveLength(0)
    expect(m.byId('fleet-job-undismiss')).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-5: the dismissed note reads without a name when attentionDismissedByName is null', async () => {
    const m = mountEnginePage({
      job: dismissedJob({ attentionDismissedByName: null }),
      records: [],
      permissions: [DISMISS_KEY],
    })
    await m.settle()

    expect(m.app.textOf(node(m, 'fleet-job-dismissed-note'))).toBe('Dismissed')
    expect(m.app.text()).not.toContain('Dismissed by')
    m.app.unmount()
  })

  test('AC-6: the dismissed note carries no Undo for a viewer without fleet.job.dismiss', async () => {
    const m = mountEnginePage({ job: dismissedJob(), records: [], permissions: [] })
    await m.settle()

    // The note itself is still shown: the dismissal is everyone's, not only the key holder's.
    expect(m.app.textOf(node(m, 'fleet-job-dismissed-note'))).toBe('Dismissed by Alice')
    expect(m.byId('fleet-job-undismiss')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-7: clicking Undo calls undismiss with this job id', async () => {
    const undismissResponse = jest.fn(async () => dismissedJob({ attentionDismissedAt: null, attentionDismissedByName: null }))
    const m = mountEnginePage({ job: dismissedJob(), records: [], permissions: [DISMISS_KEY], undismissResponse })
    await m.settle()

    await click(m, 'fleet-job-undismiss')

    expect(undismissResponse).toHaveBeenCalledWith('j1')
    m.app.unmount()
  })

  test('AC-9: the note is gone once the undismiss answer has attentionDismissedAt null', async () => {
    const undismissResponse = jest.fn(async () => dismissedJob({ attentionDismissedAt: null, attentionDismissedByName: null }))
    const m = mountEnginePage({ job: dismissedJob(), records: [], permissions: [DISMISS_KEY], undismissResponse })
    await m.settle()
    expect(m.byId('fleet-job-dismissed')).toHaveLength(1)

    await click(m, 'fleet-job-undismiss')

    expect(m.byId('fleet-job-dismissed')).toHaveLength(0)
    expect(m.app.text()).not.toContain('Dismissed by Alice')
    // The failure needs attention again, so Dismiss is offered back.
    expect(m.byId('fleet-job-dismiss')).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-10: a pending dismiss keeps the job on screen and disables Dismiss', async () => {
    const failed = jobFixture({ state: 'FAILED', stateReason: 'runnerFailed' })
    const dismissResponse = jest.fn(async () => pendingDismissAnswer())
    const m = mountEnginePage({ job: failed, records: [], permissions: [DISMISS_KEY], dismissResponse })
    await m.settle()

    await click(m, 'fleet-job-dismiss')

    expect(dismissResponse).toHaveBeenCalledTimes(1)
    // Nothing was dismissed: the job stays as it was and no note appears.
    expect(m.app.text()).toContain('runnerFailed')
    expect(m.byId('fleet-job-dismissed')).toHaveLength(0)
    expect(node(m, 'fleet-job-dismiss').props.disabled).toBe(true)
    expect(m.app.textOf(node(m, 'fleet-job-dismiss-pending-approval'))).toContain(DISMISS_REQUEST)
    expect(m.held(`fleet.job.dismiss:j1`)).not.toBeNull()
    m.app.unmount()
  })

  test('AC-11: a pending undo keeps the dismissed note and disables Undo', async () => {
    const undismissResponse = jest.fn(async () => pendingDismissAnswer())
    const m = mountEnginePage({ job: dismissedJob(), records: [], permissions: [DISMISS_KEY], undismissResponse })
    await m.settle()

    await click(m, 'fleet-job-undismiss')

    expect(undismissResponse).toHaveBeenCalledTimes(1)
    expect(m.app.textOf(node(m, 'fleet-job-dismissed-note'))).toBe('Dismissed by Alice')
    expect(node(m, 'fleet-job-undismiss').props.disabled).toBe(true)
    expect(m.app.textOf(node(m, 'fleet-job-undismiss-pending-approval'))).toContain(DISMISS_REQUEST)
    // Distinct hold keys, the same pending permission key.
    expect(m.held(`fleet.job.undismiss:j1`)).not.toBeNull()
    expect(m.held(`fleet.job.dismiss:j1`)).toBeNull()
    m.app.unmount()
  })

  test('AC-12: a live update after the held dismiss was rejected enables Dismiss again', async () => {
    const failed = jobFixture({ state: 'FAILED', stateReason: 'runnerFailed' })
    const rejected = request(DISMISS_REQUEST, { permissionKey: DISMISS_KEY, status: 'rejected' })
    const m = mountEnginePage({
      job: failed,
      records: [rejected],
      permissions: [DISMISS_KEY],
      dismissResponse: jest.fn(async () => pendingDismissAnswer()),
      jobAnswers: [failed],
    })
    await m.settle()
    expect(node(m, 'fleet-job-dismiss').props.disabled).toBeFalsy()

    await click(m, 'fleet-job-dismiss')
    expect(node(m, 'fleet-job-dismiss').props.disabled).toBe(true)

    await liveReload(m)

    expect(m.byId('fleet-job-dismiss')).toHaveLength(1)
    expect(node(m, 'fleet-job-dismiss').props.disabled).toBeFalsy()
    expect(m.byId('fleet-job-dismiss-pending-approval')).toHaveLength(0)
    expect(m.held(`fleet.job.dismiss:j1`)).toBeNull()
    m.app.unmount()
  })

  test('AC-15: applying a dismiss response keeps the requester name and thread title the answer nulls', async () => {
    const thread = jobFixture({ command: 'THREAD', feature: 'thread-cm1', state: 'FAILED', threadTitle: 'Fix login flow', requesterName: 'codex-bot' })
    const dismissResponse = jest.fn(async () => jobFixture({
      ...thread, threadTitle: null, requesterName: null, attentionDismissedAt: DISMISSED_AT, attentionDismissedByName: 'Alice',
    }))
    const m = mountEnginePage({ job: thread, records: [], permissions: [DISMISS_KEY], dismissResponse })
    await m.settle()

    await click(m, 'fleet-job-dismiss')

    expect(m.app.one('[data-stub="page-header"]')?.props.title).toBe('Fix login flow')
    expect(m.app.text()).toContain('codex-bot')
    expect(m.app.text()).not.toContain('Former member')
    // The dismissal the response carries is applied — only the two labels are preserved.
    expect(m.app.textOf(node(m, 'fleet-job-dismissed-note'))).toBe('Dismissed by Alice')
    m.app.unmount()
  })

  test('B3: an in-flight live reload started before a successful dismiss cannot restore the undismissed job', async () => {
    const failed = jobFixture({ state: 'FAILED' })
    const dismissed = jobFixture({ ...failed, attentionDismissedAt: DISMISSED_AT, attentionDismissedByName: 'Alice' })
    const stale = deferred<FleetJobDto>()
    const dismissResponse = jest.fn(async () => dismissed)
    const m = mountEnginePage({
      job: failed, records: [], permissions: [DISMISS_KEY], dismissResponse,
      jobAnswers: [failed, () => stale.promise],
    })
    await m.settle()

    // The live read started before the dismissal is still in flight when the dismiss succeeds.
    await liveReload(m)
    await click(m, 'fleet-job-dismiss')
    expect(m.app.textOf(node(m, 'fleet-job-dismissed-note'))).toBe('Dismissed by Alice')

    stale.resolve(failed)
    await m.settle()

    // The older read is dropped whole; it cannot remove the note the mutation just applied.
    expect(m.app.textOf(node(m, 'fleet-job-dismissed-note'))).toBe('Dismissed by Alice')
    expect(m.byId('fleet-job-dismissed')).toHaveLength(1)
    expect(m.byId('fleet-job-dismiss')).toHaveLength(0)
    m.app.unmount()
  })

  test('B3: an in-flight live reload started before a successful undo cannot restore the dismissed job', async () => {
    const dismissed = dismissedJob()
    const undismissed = dismissedJob({ attentionDismissedAt: null, attentionDismissedByName: null })
    const stale = deferred<FleetJobDto>()
    const undismissResponse = jest.fn(async () => undismissed)
    const m = mountEnginePage({
      job: dismissed, records: [], permissions: [DISMISS_KEY], undismissResponse,
      jobAnswers: [dismissed, () => stale.promise],
    })
    await m.settle()
    expect(m.byId('fleet-job-dismissed')).toHaveLength(1)

    await liveReload(m)
    await click(m, 'fleet-job-undismiss')
    expect(m.byId('fleet-job-dismissed')).toHaveLength(0)

    stale.resolve(dismissed)
    await m.settle()

    // The undo stays applied; the older read cannot bring the dismissed note back.
    expect(m.byId('fleet-job-dismissed')).toHaveLength(0)
    expect(m.byId('fleet-job-dismiss')).toHaveLength(1)
    m.app.unmount()
  })
})
