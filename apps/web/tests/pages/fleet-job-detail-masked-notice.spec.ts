/** The job page's Overview says which masked variables a job started without. */
import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, h, nextTick, reactive, ref, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import type { FleetJobDto } from '../../lib/fleet-types'

const pageFile = webFile('pages', '[project]', 'fleet', 'jobs', '[id]', 'index.vue')

type JobOver = Partial<FleetJobDto> & Record<string, unknown>

const jobFixture = (over: JobOver = {}): FleetJobDto =>
  ({
    id: 'j1',
    projectId: 'p1',
    repoId: 'r1',
    ref: 'main',
    command: 'RUN',
    feature: 'login',
    planFrom: null,
    profiles: [],
    maxCostUsd: '5.0000',
    bashMode: 'raw',
    approvalTimeoutSec: 600,
    pendingApprovals: 0,
    selectorLabels: [],
    pinnedRunnerId: null,
    runnerId: null,
    leaseEpoch: 1,
    state: 'COMPLETED',
    stateReason: null,
    requestedById: 'u1',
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
  }) as unknown as FleetJobDto

function mountPage(job: FleetJobDto, read: () => unknown[]) {
  const get = jest.fn(async () => job)
  const events = jest.fn(async () => ({ records: read(), total: read().length, current: 1, size: 50, hasNext: false, hasPrev: false }))
  let live: ((event: { jobId: string }) => void) | undefined
  const route = reactive({ params: { project: 'koda', id: 'j1' } })
  const stubAnalytics = {
    name: 'StubJobAnalytics',
    setup: () => () => h('div', { 'data-testid': 'stub-analytics' }),
  }
  const stubPrDialog = {
    name: 'StubConfigPrDialog',
    props: ['open', 'mode', 'busy'],
    setup: () => () => h('div', { 'data-testid': 'stub-pr-dialog' }),
  }
  const stubBanner = {
    name: 'StubFleetBudgetBanner',
    props: ['slug', 'repoName'],
    setup: () => () => h('div', { 'data-testid': 'stub-budget-banner' }),
  }
  const app = mountSfc(pageFile, {
    components: { ...uiStubs, FleetBudgetBanner: stubBanner },
    alias: {
      '~/composables/useApi': apiModule,
      '~/composables/useFleetRulings': { useFleetRulings: () => ({ list: jest.fn(async () => []), create: jest.fn() }) },
      '~/composables/useApprovalInbox': {
        useApprovalInbox: () => ({ listForJob: jest.fn(async () => []) }),
      },
      '~/composables/useApprovalCountdown': {
        useApprovalCountdown: () => ({ now: ref(new Date('2026-10-03T00:00:00.000Z')) }),
      },
      '~/components/fleet/JobAnalytics.vue': {
        __esModule: true,
        default: stubAnalytics,
      },
      '~/components/fleet/config/ConfigPrDialog.vue': {
        __esModule: true,
        default: stubPrDialog,
      },
    },
    globals: {
      ref,
      computed,
      watch,
      nextTick,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      definePageMeta: () => undefined,
      useRoute: () => route,
      useI18n: () => enI18n(),
      useAppToast: () => toastRecorder(),
      useAuth: () => ({ user: ref({ id: 'u1' }) }),
      useFleetJobs: () => ({
        get,
        events,
        cancel: jest.fn(),
        requeue: jest.fn(),
        downloadBundle: jest.fn(),
      }),
      useFleetDispatchOptions: () => ({
        settled: ref(true),
        load: jest.fn(async () => undefined),
        repoName: (id: string) => id,
        runnerName: (id: string | null) => id,
      }),
      useProjectMemberNames: () => ({
        load: jest.fn(async () => undefined),
        nameOf: () => null,
      }),
      useFleetRepoConfig: () => ({
        submitRegenerate: jest.fn(),
      }),
      // Permissions P1 US-008: the job page reads its gates from the project key set.
      useProjectPermissions: () => projectPermissionsStub([]),
      useFleetJobLogs: () => ({
        list: jest.fn(async () => ({ attempts: [] })),
      }),
      useProjectEvents: (_slug: string, handlers: { onFleetJob: (event: { jobId: string }) => void }) => { live = handlers.onFleetJob },
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await nextTick()
    }
  }
  return { app, settle, events, publish: () => live?.({ jobId: 'j1' }) }
}

const line = (reason: string, names = 'API_KEY, OTHER_KEY') => `masked variables withheld: ${reason} (${names})`
const notice = (seq: number, message: string, leaseEpoch = 1) => ({
  id: `e${seq}`, seq, leaseEpoch, runnerSeq: seq, type: 'lifecycle', payload: { level: 'warn', message }, createdAt: '2026-10-01T00:00:00.000Z',
})
const NOTICE = '[data-testid="fleet-job-masked-notice"]'

async function shownFor(job: FleetJobDto, records: unknown[]): Promise<string | null> {
  const { app, settle } = mountPage(job, () => records)
  await settle()
  const found = app.find(NOTICE)
  const text = found.length === 0 ? null : app.textOf(found[0])
  app.unmount()
  return text
}

describe('job detail masked variable notice', () => {
  test.each(['RUNNING', 'COMPLETED'] as const)('a %s job says what was left out, on the overview', async (state) => {
    const { app, settle } = mountPage(jobFixture({ state }), () => [notice(3, line('open_network'))])
    await settle()
    const found = app.find(NOTICE)
    expect(found).toHaveLength(1)
    expect(found[0]?.props.role).toBe('status')
    const text = app.textOf(found[0])
    expect(text).toContain("Masked variables were left out: this repository's nax sandbox does not limit the network.")
    expect(text).toContain('Variables: API_KEY, OTHER_KEY')
    app.unmount()
  })

  test('shows nothing for a job without a notice', async () => {
    expect(await shownFor(jobFixture(), [notice(1, 'started')])).toBeNull()
  })

  test('shows the latest of two', async () => {
    const text = await shownFor(jobFixture(), [notice(2, line('open_network', 'OLD_KEY')), notice(9, line('no_helper', 'NEW_KEY'))])
    expect(text).toContain("the runner's secret helper is not switched on.")
    expect(text).toContain('NEW_KEY')
    expect(text).not.toContain('OLD_KEY')
  })

  test('leaves out the notice of an earlier attempt', async () => {
    expect(await shownFor(jobFixture({ leaseEpoch: 2 }), [notice(2, line('open_network'), 1)])).toBeNull()
  })

  /** The server's own state row, written under the epoch the job was left with. */
  const ended = (seq: number, to: string, leaseEpoch: number, by = 'server') => ({
    id: `e${seq}`, seq, leaseEpoch, runnerSeq: null, type: 'state', payload: { from: 'RUNNING', to, by }, createdAt: '2026-10-01T00:00:00.000Z',
  })

  test.each(['CRASHED', 'CANCELLED', 'FAILED'] as const)('keeps the line of a job the server ended as %s', async (state) => {
    const job = jobFixture({ state, runnerId: 'run1', leaseEpoch: 2 })
    expect(await shownFor(job, [notice(2, line('open_network')), ended(3, state, 2)])).toContain('API_KEY, OTHER_KEY')
  })

  test.each([
    ['requeued and waiting', { state: 'QUEUED', runnerId: null, leaseEpoch: 2 }, []],
    ['requeued and cancelled while waiting', { state: 'CANCELLED', runnerId: null, leaseEpoch: 2 }, [ended(3, 'CANCELLED', 2)]],
    ['ended by its runner under a later epoch', { state: 'FAILED', runnerId: 'run1', leaseEpoch: 2 }, [ended(3, 'FAILED', 2, 'runner')]],
    ['running again', { state: 'RUNNING', runnerId: 'run1', leaseEpoch: 2 }, [ended(3, 'CRASHED', 1)]],
  ] as const)('shows no earlier line for a job %s', async (_case, over, after) => {
    expect(await shownFor(jobFixture(over), [notice(2, line('open_network')), ...after])).toBeNull()
  })

  test('takes nothing older than the attempt the server ended', async () => {
    const job = jobFixture({ state: 'CRASHED', runnerId: 'run1', leaseEpoch: 4 })
    expect(await shownFor(job, [notice(2, line('open_network'), 1), ended(3, 'CRASHED', 4)])).toBeNull()
  })

  test('shows the raw line for a reason it does not know', async () => {
    expect(await shownFor(jobFixture(), [notice(2, line('something_new'))])).toContain(line('something_new'))
  })

  test('appears when the line arrives with a live event', async () => {
    let records: unknown[] = []
    const { app, settle, publish } = mountPage(jobFixture({ state: 'RUNNING' }), () => records)
    await settle()
    expect(app.find(NOTICE)).toHaveLength(0)
    records = [notice(4, line('nax_version'))]
    publish()
    await new Promise((resolve) => setTimeout(resolve, 350))
    await settle()
    expect(app.textOf(app.find(NOTICE)[0])).toContain('the runner needs nax 0.96.22 or newer.')
    app.unmount()
  })
})
