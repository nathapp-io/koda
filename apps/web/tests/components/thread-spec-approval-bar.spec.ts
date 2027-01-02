import { beforeAll, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import type { ThreadDetailDto, ThreadWorktreeDto, ThreadWriteResult } from '~/lib/thread-types'

const file = webFile('components', 'fleet', 'threads', 'ThreadSpecApprovalBar.vue')
const wt = (repoId: string, over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: repoId, threadId: 'th', repoId, repo: `owner/${repoId}`, feature: `f-${repoId}`, baseRef: 'main', specPath: 'spec.md',
  writtenPaths: [], publishedSha: 'sha', mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null, specPublished: true, lastWrite: null, stale: false, prUrl: null, prNumber: null,
  prError: null, prReviewJobId: null, prReviewError: null, handoff: { plan: null, run: null }, latestSpecSha256: 'hash',
  publishedSpecSha256: 'hash', latestSpecVersion: 1, ...over,
})
const thread = (rows: ThreadWorktreeDto[], over: Partial<ThreadDetailDto> = {}): ThreadDetailDto => ({
  id: 'th', kind: 'PROJECT', repoId: null, baseRef: null, feature: null, title: 'Thread', createdById: 'u', runnerId: null,
  backend: { kind: 'native', model: 'model-x' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5', costUsd: '0',
  tokens: null, specPath: null, pendingQuestion: null, session: null, lastActivityAt: '', createdAt: '', activeJob: null,
  preApproval: null, sendRefusal: null, handoff: { plan: null, run: null }, worktrees: rows, ...over,
})
const publishedWrite = (jobId: string, at = '2026-12-18T10:00:00.000Z'): ThreadWriteResult => ({
  kind: 'published', jobId, at, sha: 'sha', paths: [], ignored: [],
})
const confirmedPublished = (repoId: string, jobId = `job-${repoId}`): ThreadWorktreeDto =>
  wt(repoId, { writtenPaths: [], publishedSha: 'sha', lastWrite: publishedWrite(jobId) })
const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await Vue.nextTick()
    await new Promise(resolve => setImmediate(resolve))
  }
  await Vue.nextTick()
}
const click = async (node: FakeNode | undefined) => {
  expect(node).toBeDefined()
  ;(node?.props.onClick as (() => void) | undefined)?.()
  await settle()
}

interface MountOptions {
  rows?: ThreadWorktreeDto[]
  response?: unknown
  publish?: jest.Mock
  keys?: string[]
  userId?: string
  thread?: ThreadDetailDto
  publishTimeoutMs?: number
  flowRecords?: Vue.Ref<Array<{ id: string; state: string; repoId?: string }>>
  recordCreated?: jest.Mock
  loadFlows?: jest.Mock
  /** US-013: the page-owned flow status the bar renders while its started flow is live. */
  flowStatus?: Record<string, unknown> | null
}

async function mount(over: MountOptions = {}) {
  const rows = over.rows ?? [wt('r1')]
  const response = over.response ?? {}
  const post = jest.fn(async (_path: string, _body: Record<string, unknown>) => {
    if (response instanceof Error || (response !== null && typeof response === 'object' && 'status' in response && typeof (response as { status: number }).status === 'number')) throw response
    return response
  })
  const publish = over.publish ?? jest.fn(async (_repoId: string) => ({ ok: true }))
  const keys = over.keys ?? ['thread.publish', 'fleet.flow.create', 'fleet.flow.start']
  const userId = over.userId ?? 'u'
  const app = mountSfc(file, {
    props: {
      slug: 'proj',
      thread: over.thread ?? thread(rows),
      publish,
      ...(over.publishTimeoutMs === undefined ? {} : { publishTimeoutMs: over.publishTimeoutMs }),
      ...(over.flowStatus === undefined ? {} : { flowStatus: over.flowStatus }),
    },
    components: { ...uiStubs, FleetTicketPicker: { props: ['slug', 'modelValue', 'testId'], emits: ['update:modelValue', 'update:pending'], template: '<div :data-testid="testId" :data-tickets="modelValue.join()" @click="$emit(\'update:pending\', \'KEY-1\')" />' } },
    alias: {
      '~/composables/useThreadFlows': {
        useThreadFlows: () => ({
          records: over.flowRecords ?? Vue.ref([]),
          load: over.loadFlows ?? jest.fn(async () => undefined),
          recordCreated: over.recordCreated ?? jest.fn(),
        }),
      },
      '~/composables/useApi': {
        useApi: () => ({ $api: { post } }),
        extractApiError: (error: unknown) => error instanceof Error
          ? error.message
          : (error as { data?: { message?: string } })?.data?.message ?? 'API error',
      },
    },
    globals: {
      useI18n: () => enI18n(),
      useAuth: () => ({ user: Vue.ref({ id: userId }) }),
      useProjectPermissions: () => projectPermissionsStub(keys),
    },
  })
  await settle()
  return { app, post, publish, setThread: (next: ThreadDetailDto) => { app.setProps({ thread: next }) } }
}

// The first mount pays mount-sfc's TypeScript compile of the component and every module it imports,
// which is over Jest's 5 s budget under the repo gate's parallel load. Pay it here, with its own
// budget: the tests below keep the default timeout for the behaviour they assert.
beforeAll(async () => {
  const warm = await mount()
  warm.app.unmount()
}, 60_000)

describe('US-011 ThreadSpecApprovalBar', () => {
  test('AC-8/AC-9: a viewer without publish permission gets an accessible reason and linked button title', async () => {
    const { app } = await mount({ rows: [wt('r1', { writtenPaths: ['spec.md'] })], keys: [] })
    const reason = app.one('[data-testid="bundle-action-reason"]')
    const button = app.one('[data-testid="bundle-action"]')
    expect(reason && app.textOf(reason)).toBe('You do not have the permission this step needs.')
    expect(button?.props['aria-describedby']).toBe('bundle-action-reason')
    expect(button?.props.title).toBe('You do not have the permission this step needs.')
    app.unmount()
  })

  test("AC-10: another user's live RUNNING session explains the disabled publish action", async () => {
    const { app } = await mount({ rows: [wt('r1', { writtenPaths: ['spec.md'] })], keys: ['thread.publish'], userId: 'viewer', thread: thread([wt('r1', { writtenPaths: ['spec.md'] })], { activeJob: { id: 'j', state: 'RUNNING', requesterUserId: 'other' } }) })
    expect(app.textOf(app.one('[data-testid="bundle-action-reason"]') as FakeNode)).toBe("Another person's live session is open on this thread; only they can publish from it.")
    app.unmount()
  })

  test('AC-11: a live flow for a bar repository explains the blocked start action', async () => {
    const { app } = await mount({ flowRecords: Vue.ref([{ id: 'f', repoId: 'r1', state: 'RUNNING' }]) })
    expect(app.textOf(app.one('[data-testid="bundle-action-reason"]') as FakeNode)).toBe('A flow is already running for one of these repositories.')
    app.unmount()
  })

  test('AC-12: a zero cap explains the blocked start action', async () => {
    const { app } = await mount()
    ;(app.find('input')[0]?.props.onInput as (event: unknown) => void)({ target: { value: '0' } })
    await settle()
    expect(app.textOf(app.one('[data-testid="bundle-action-reason"]') as FakeNode)).toBe('Fix the cost caps above first.')
    app.unmount()
  })

  test('AC-13: a bundle started by this bar shows no blocked reason', async () => {
    const flowRecords = Vue.ref<Array<{ id: string; state: string; repoId?: string }>>([])
    const recordCreated = jest.fn((flow: { id: string; state: string; repoId?: string }) => { flowRecords.value = [flow] })
    const { app } = await mount({ flowRecords, recordCreated, response: [{ id: 'f', repoId: 'r1', state: 'RUNNING' }] })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.one('[data-testid="bundle-started"]')).toBeDefined()
    expect(app.one('[data-testid="bundle-action-reason"]')).toBeUndefined()
    app.unmount()
  })

  test('#700: an archived thread disables Publish with the archived reason', async () => {
    const rows = [wt('r1', { writtenPaths: ['spec.md'] })]
    const publish = jest.fn(async (_repoId: string) => ({ ok: true }))
    const { app } = await mount({ rows, publish, thread: thread(rows, { status: 'ARCHIVED', archivedAt: '2026-12-19T10:00:00.000Z' }) })
    const button = app.one('[data-testid="bundle-action"]')
    expect(app.textOf(button as FakeNode)).toContain('Publish specs')
    expect(button?.props.disabled).toBe(true)
    expect(app.textOf(app.one('[data-testid="bundle-action-reason"]') as FakeNode)).toBe('This thread is archived, so its specs cannot be published or started.')
    expect(button?.props['aria-describedby']).toBe('bundle-action-reason')
    expect(button?.props.title).toBe('This thread is archived, so its specs cannot be published or started.')
    await click(button)
    expect(publish).not.toHaveBeenCalled()
    app.unmount()
  })

  test('#700: an archived thread disables Start with the archived reason, ahead of other reasons', async () => {
    const { app, post } = await mount({ keys: [], flowRecords: Vue.ref([{ id: 'f', repoId: 'r1', state: 'RUNNING' }]), thread: thread([wt('r1')], { status: 'ARCHIVED', archivedAt: '2026-12-19T10:00:00.000Z' }) })
    const button = app.one('[data-testid="bundle-action"]')
    expect(app.textOf(button as FakeNode)).toContain('Approve & start flow')
    expect(button?.props.disabled).toBe(true)
    expect(app.textOf(app.one('[data-testid="bundle-action-reason"]') as FakeNode)).toBe('This thread is archived, so its specs cannot be published or started.')
    await click(button)
    expect(post).not.toHaveBeenCalled()
    app.unmount()
  })

  test('AC-14: an enabled action has no blocked reason or aria-describedby', async () => {
    const { app } = await mount()
    expect(app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(false)
    expect(app.one('[data-testid="bundle-action-reason"]')).toBeUndefined()
    expect(app.one('[data-testid="bundle-action"]')?.props['aria-describedby']).toBeUndefined()
    app.unmount()
  })
  test('AC-5, AC-10: renders repository rows with default caps and total; editing a cap updates total', async () => {
    const { app } = await mount({ rows: [wt('r1'), wt('r2')] })
    expect(app.find('input').map(input => input.props.value)).toEqual([10, 10])
    expect(app.textOf(app.find('[data-testid="bundle-total"]')[0])).toContain('20.00')
    expect(app.textOf(app.root)).toContain('owner/r1')
    expect(app.textOf(app.root)).toContain('feat/f-r2')
    const input = app.find('input')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: '4' } })
    await settle()
    expect(app.textOf(app.find('[data-testid="bundle-total"]')[0])).toContain('14.00')
    app.unmount()
  })

  test('AC-5: only worktrees with stored specs render and enter the bundle body', async () => {
    const { app, post } = await mount({ rows: [wt('visible'), wt('hidden', { latestSpecVersion: null })] })
    expect(app.find('input')).toHaveLength(1)
    expect(app.textOf(app.root)).not.toContain('owner/hidden')
    await click(app.one('[data-testid="bundle-action"]'))
    expect(post).toHaveBeenCalledWith('/projects/proj/threads/th/flow-bundles', {
      repos: [{ repoId: 'visible', specSha: 'sha', costCapUsd: 10, tickets: [] }], roles: { reviewer: 'model-x', supervisor: 'model-x' },
    })
    app.unmount()
  })

  test('#697: a refusal-only worktree is neither listed nor sent in the bundle body', async () => {
    const refused = wt('refused', {
      latestSpecVersion: null,
      specRefusal: { reason: 'too_large', bytes: 300000, at: '2026-12-19T08:00:00.000Z' },
    })
    const { app, post } = await mount({ rows: [wt('visible'), refused] })
    expect(app.find('input')).toHaveLength(1)
    expect(app.textOf(app.root)).not.toContain('owner/refused')
    await click(app.one('[data-testid="bundle-action"]'))
    expect(post).toHaveBeenCalledWith('/projects/proj/threads/th/flow-bundles', {
      repos: [{ repoId: 'visible', specSha: 'sha', costCapUsd: 10, tickets: [] }], roles: { reviewer: 'model-x', supervisor: 'model-x' },
    })
    app.unmount()
  })

  test('#695: a removed worktree is neither listed, totalled nor sent in the bundle body', async () => {
    const removed = wt('gone', { removedAt: '2026-12-19T03:11:24.290Z', removedReason: 'pr_done', latestSpecVersion: 4 })
    const { app, post } = await mount({ rows: [removed, wt('live')] })
    expect(app.find('input')).toHaveLength(1)
    expect(app.textOf(app.root)).not.toContain('owner/gone')
    expect(app.textOf(app.find('[data-testid="bundle-total"]')[0])).toContain('10.00')
    await click(app.one('[data-testid="bundle-action"]'))
    expect(post).toHaveBeenCalledWith('/projects/proj/threads/th/flow-bundles', {
      repos: [{ repoId: 'live', specSha: 'sha', costCapUsd: 10, tickets: [] }], roles: { reviewer: 'model-x', supervisor: 'model-x' },
    })
    app.unmount()
  })

  test('AC-6, AC-11: publish step invokes each unpublished repo only; refreshed thread shows start step', async () => {
    const { app, publish, setThread } = await mount({ rows: [wt('r1', { writtenPaths: ['spec.md'] }), wt('r2')] })
    expect(app.textOf(app.one('[data-testid="bundle-action"]') as FakeNode)).toBe('Publish specs')
    await click(app.one('[data-testid="bundle-action"]'))
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith('r1')
    setThread(thread([confirmedPublished('r1'), wt('r2')]))
    await settle()
    expect(app.textOf(app.one('[data-testid="bundle-action"]') as FakeNode)).toBe('Approve & start flow')
    app.unmount()
  })

  test('branch fix B4: two unpublished worktrees publish one at a time, waiting for the confirmed outcome', async () => {
    let resolveR1!: (value: unknown) => void
    let resolveR2!: (value: unknown) => void
    const publish = jest.fn((repoId: string) => new Promise(resolve => {
      if (repoId === 'r1') resolveR1 = resolve
      else resolveR2 = resolve
    })) as unknown as jest.Mock
    const rows = [wt('r1', { writtenPaths: ['spec.md'] }), wt('r2', { writtenPaths: ['spec.md'] })]
    const { app, publish: publishMock, setThread } = await mount({ rows, publish })

    await click(app.one('[data-testid="bundle-action"]'))
    expect(publishMock.mock.calls.map(call => call[0])).toEqual(['r1'])

    resolveR1({ ok: true })
    await settle()
    // The POST answered, but the publish is not confirmed yet: the second repository must wait.
    expect(publishMock.mock.calls.map(call => call[0])).toEqual(['r1'])

    setThread(thread([confirmedPublished('r1'), (rows[1] as ThreadWorktreeDto)]))
    await settle()
    expect(publishMock.mock.calls.map(call => call[0])).toEqual(['r1', 'r2'])

    resolveR2({ ok: true })
    await settle()
    setThread(thread([confirmedPublished('r1'), confirmedPublished('r2')]))
    await settle()
    expect(app.textOf(app.one('[data-testid="bundle-action"]') as FakeNode)).toBe('Approve & start flow')
    app.unmount()
  })

  test('branch fix B4: a failed publish result stops the sequence and renders the API error', async () => {
    const publish = jest.fn(async () => ({ ok: false, error: new Error('publish denied') })) as unknown as jest.Mock
    const rows = [wt('r1', { writtenPaths: ['spec.md'] }), wt('r2', { writtenPaths: ['spec.md'] })]

    const { app, publish: publishMock } = await mount({ rows, publish })
    await click(app.one('[data-testid="bundle-action"]'))

    expect(publishMock).toHaveBeenCalledTimes(1)
    expect(app.textOf(app.one('[data-testid="bundle-error"]') as FakeNode)).toBe('publish denied')
    app.unmount()
  })

  test('branch fix B4: a publish that ends publish_failed stops before the next repository', async () => {
    const rows = [wt('r1', { writtenPaths: ['spec.md'] }), wt('r2', { writtenPaths: ['spec.md'] })]

    const { app, publish, setThread } = await mount({ rows })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(publish).toHaveBeenCalledTimes(1)
    setThread(thread([
      wt('r1', { writtenPaths: ['spec.md'], lastWrite: { kind: 'publish_failed', jobId: 'job-r1', at: '2026-12-18T10:00:00.000Z', reason: 'git_error' } }),
      (rows[1] as ThreadWorktreeDto),
    ]))
    await settle()

    expect(publish).toHaveBeenCalledTimes(1)
    expect(app.textOf(app.one('[data-testid="bundle-error"]') as FakeNode)).toBe('Could not publish every spec.')
    app.unmount()
  })

  test('branch fix B4: a pending publish approval stops the sequence and shows the waiting note', async () => {
    const publish = jest.fn(async () => ({ ok: false, pendingApproval: 'req-1' })) as unknown as jest.Mock
    const rows = [wt('r1', { writtenPaths: ['spec.md'] }), wt('r2', { writtenPaths: ['spec.md'] })]

    const { app, publish: publishMock } = await mount({ rows, publish })
    await click(app.one('[data-testid="bundle-action"]'))

    expect(publishMock).toHaveBeenCalledTimes(1)
    expect(app.one('[data-testid="bundle-waiting"]')).toBeDefined()
    app.unmount()
  })

  test('branch fix B4: a publication that never confirms times out without dispatching the next repository', async () => {
    const rows = [wt('r1', { writtenPaths: ['spec.md'] }), wt('r2', { writtenPaths: ['spec.md'] })]

    const { app, publish } = await mount({ rows, publishTimeoutMs: 20 })
    await click(app.one('[data-testid="bundle-action"]'))
    await new Promise(resolve => setTimeout(resolve, 60))
    await settle()

    expect(publish).toHaveBeenCalledTimes(1)
    expect(app.textOf(app.one('[data-testid="bundle-error"]') as FakeNode)).toBe('Timed out waiting for a publish to finish.')
    app.unmount()
  })

  test('branch fix B4: waits for the dispatched standalone publish job to cease being active', async () => {
    const rows = [wt('r1', { writtenPaths: ['spec.md'] }), wt('r2', { writtenPaths: ['spec.md'] })]
    const publish = jest.fn(async () => ({ ok: true, publishJobId: 'job-r1' })) as unknown as jest.Mock
    const { app, publish: publishMock, setThread } = await mount({ rows, publish })

    await click(app.one('[data-testid="bundle-action"]'))
    expect(publishMock).toHaveBeenCalledTimes(1)

    // The published write is visible, but its standalone job is still running: a POST now is refused threads.busy.
    const running = { activeJob: { id: 'job-r1', state: 'RUNNING', requesterUserId: 'u' } }
    setThread(thread([confirmedPublished('r1', 'job-r1'), rows[1] as ThreadWorktreeDto], running))
    await settle()
    expect(publishMock).toHaveBeenCalledTimes(1)

    setThread(thread([confirmedPublished('r1', 'job-r1'), rows[1] as ThreadWorktreeDto], { activeJob: null }))
    await settle()
    expect(publishMock.mock.calls.map(call => call[0])).toEqual(['r1', 'r2'])
    app.unmount()
  })

  test('branch fix B4: a moved writtenPaths does not confirm an older published write', async () => {
    const rows = [
      wt('r1', { writtenPaths: ['spec.md'], lastWrite: publishedWrite('job-old') }),
      wt('r2', { writtenPaths: ['spec.md'] }),
    ]
    const { app, publish, setThread } = await mount({ rows, publishTimeoutMs: 20 })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(publish).toHaveBeenCalledTimes(1)

    // Only writtenPaths moved: the newest write is still the one the bar saw before it dispatched this publish.
    setThread(thread([wt('r1', { writtenPaths: [], lastWrite: publishedWrite('job-old') }), rows[1] as ThreadWorktreeDto]))
    await new Promise(resolve => setTimeout(resolve, 60))
    await settle()

    expect(publish).toHaveBeenCalledTimes(1)
    expect(app.textOf(app.one('[data-testid="bundle-error"]') as FakeNode)).toBe('Timed out waiting for a publish to finish.')
    app.unmount()
  })

  test('branch fix B8: only the active live session requester may publish it, even holding thread.publish', async () => {
    const liveSession = () => ({ activeJob: { id: 'job-1', state: 'RUNNING', requesterUserId: 'requester' } })
    const rows = [wt('r1', { writtenPaths: ['spec.md'] })]

    const other = await mount({ rows, keys: ['thread.publish'], userId: 'other', thread: thread(rows, liveSession()) })
    expect(other.app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(true)
    other.app.unmount()

    const own = await mount({ rows, keys: ['thread.publish'], userId: 'requester', thread: thread(rows, liveSession()) })
    expect(own.app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(false)
    own.app.unmount()
  })

  test('branch fix B8: a RUNNING session the API maps to no requester (an agent\'s own) disables the control', async () => {
    const rows = [wt('r1', { writtenPaths: ['spec.md'] })]
    // The API answers `requesterUserId: null` for a non-USER requester, and refuses this viewer's publish with
    // threads.sessionOtherPrincipal: the control must not be offered at all.
    const agentSession = () => ({ activeJob: { id: 'job-1', state: 'RUNNING', requesterUserId: null } })

    const blocked = await mount({ rows, keys: ['thread.publish'], userId: 'u1', thread: thread(rows, agentSession()) })
    expect(blocked.app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(true)
    blocked.app.unmount()

    // Without a live session the same viewer keeps the control.
    const idle = await mount({ rows, keys: ['thread.publish'], userId: 'u1', thread: thread(rows, { activeJob: null }) })
    expect(idle.app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(false)
    idle.app.unmount()
  })

  test('#702 W-L7: an agent\'s own live session gives its own reason, not "another person"', async () => {
    const rows = [wt('r1', { writtenPaths: ['spec.md'] })]
    const { app } = await mount({ rows, keys: ['thread.publish'], userId: 'u1', thread: thread(rows, { activeJob: { id: 'job-1', state: 'RUNNING', requesterUserId: null } }) })
    expect(app.textOf(app.one('[data-testid="bundle-action-reason"]') as FakeNode)).toBe("An agent's live session is open on this thread; publish from that session.")
    app.unmount()
  })

  test('#702 (#701 LOW2): an archived thread also disables the cap and role inputs', async () => {
    const archivedAcp = thread([wt('r1')], { status: 'ARCHIVED', archivedAt: '2026-12-19T10:00:00.000Z', backend: { kind: 'acp', agent: 'claude', model: 'claude-sonnet' } })
    const { app } = await mount({ thread: archivedAcp })
    for (const testId of ['bundle-cap-r1', 'bundle-reviewer', 'bundle-supervisor']) {
      expect(app.one(`[data-testid="${testId}"]`)?.props.disabled).toBe(true)
    }
    app.unmount()

    const active = await mount()
    expect(active.app.one('[data-testid="bundle-cap-r1"]')?.props.disabled).toBe(false)
    active.app.unmount()
  })

  test('AC-7, AC-9: sends one bundle with default roles and shows the approval wait response', async () => {
    const { app, post } = await mount({ rows: [wt('r1')], response: { id: 'request-1', permissionKey: 'fleet.flow.start', status: 'pending' } })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(post).toHaveBeenCalledWith('/projects/proj/threads/th/flow-bundles', {
      repos: [{ repoId: 'r1', specSha: 'sha', costCapUsd: 10, tickets: [] }], roles: { reviewer: 'model-x', supervisor: 'model-x' },
    })
    expect(app.one('[data-testid="bundle-waiting"]')).toBeDefined()
    app.unmount()
  })

  test('#849: starts with the open ticket of the thread, and a typed reference blocks the start until it is added', async () => {
    const ticket = { id: 't1', ref: 'KEY-5', title: 'Own', status: 'IN_PROGRESS' }
    const { app, post } = await mount({ thread: thread([wt('r1')], { ticket }) })
    const picker = () => app.one('[data-testid="bundle-tickets-r1"]')
    expect(picker()?.props['data-tickets']).toBe('KEY-5')
    await click(picker())
    await click(app.one('[data-testid="bundle-action"]'))
    expect(post).not.toHaveBeenCalled()
    expect(app.textOf(app.one('[data-testid="bundle-error"]') as FakeNode)).toBe('Add the ticket reference you typed, or clear it.')
    app.unmount()

    const clean = await mount({ thread: thread([wt('r1')], { ticket }) })
    await click(clean.app.one('[data-testid="bundle-action"]'))
    expect(clean.post.mock.calls[0]?.[1]).toMatchObject({ repos: [{ tickets: ['KEY-5'] }] })
    clean.app.unmount()
  })

  test('#682: the 409 message clears when the thread worktrees change, not on an identical refresh', async () => {
    const { app, setThread } = await mount({ rows: [wt('r1')], response: { status: 409, data: { message: 'This thread already has a live flow' } } })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.one('[data-testid="bundle-error"]')).toBeDefined()

    setThread(thread([wt('r1')]))
    await settle()
    expect(app.one('[data-testid="bundle-error"]')).toBeDefined()

    setThread(thread([wt('r1', { handoff: { plan: null, run: { jobId: 'j9' } } as unknown as ThreadWorktreeDto['handoff'] })]))
    await settle()
    expect(app.one('[data-testid="bundle-error"]')).toBeUndefined()
    app.unmount()
  })

  test('#682: a 409 shows the error and reloads the shared flows; a flow state change clears it', async () => {
    const flowRecords = Vue.ref<Array<{ id: string; state: string }>>([])
    // The refresh after the 409 brings in the live flow that caused it; that must not clear the error it explains.
    const loadFlows = jest.fn(async () => { flowRecords.value = [{ id: 'f1', state: 'APPROVED' }] })
    const { app } = await mount({
      rows: [wt('r1')], flowRecords, loadFlows,
      response: { status: 409, data: { message: 'This thread already has a live flow' } },
    })
    expect(loadFlows).not.toHaveBeenCalled()
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.textOf(app.one('[data-testid="bundle-error"]') as FakeNode)).toBe('This thread already has a live flow')
    expect(loadFlows).toHaveBeenCalledTimes(1)

    flowRecords.value = [{ id: 'f1', state: 'APPROVED' }]
    await settle()
    expect(app.one('[data-testid="bundle-error"]')).toBeDefined()

    flowRecords.value = [{ id: 'f1', state: 'STOPPED' }]
    await settle()
    expect(app.one('[data-testid="bundle-error"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-8: a status-409 API message is rendered without resetting entered caps', async () => {
    const { app } = await mount({ rows: [wt('r1')], response: { status: 409, data: { message: 'Bundle is stale for owner/r1' } } })
    const input = app.find('input')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: '4' } })
    await settle()
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.textOf(app.one('[data-testid="bundle-error"]') as FakeNode)).toBe('Bundle is stale for owner/r1')
    expect(app.find('input')[0].props.value).toBe(4)
    app.unmount()
  })

  test('branch fix B5: an ACP-backed thread requires explicit reviewer and supervisor roles before submitting', async () => {
    const acpThread = thread([wt('r1')], { backend: { kind: 'acp', agent: 'claude', model: 'claude-sonnet' } })
    const { app, post } = await mount({ thread: acpThread })

    expect(app.one('[data-testid="bundle-reviewer"]')).toBeDefined()
    expect(app.one('[data-testid="bundle-supervisor"]')).toBeDefined()
    await click(app.one('[data-testid="bundle-action"]'))
    expect(post).not.toHaveBeenCalled()
    expect(app.textOf(app.one('[data-testid="bundle-error"]') as FakeNode)).toBe('Enter a reviewer model and a supervisor model.')

    const reviewer = app.one('[data-testid="bundle-reviewer"]')
    const supervisor = app.one('[data-testid="bundle-supervisor"]')
    ;(reviewer?.props.onInput as (event: unknown) => void)({ target: { value: 'sonnet' } })
    ;(supervisor?.props.onInput as (event: unknown) => void)({ target: { value: 'opus' } })
    await settle()
    await click(app.one('[data-testid="bundle-action"]'))

    expect(post).toHaveBeenCalledWith('/projects/proj/threads/th/flow-bundles', {
      repos: [{ repoId: 'r1', specSha: 'sha', costCapUsd: 10, tickets: [] }],
      roles: { reviewer: 'sonnet', supervisor: 'opus' },
    })
    app.unmount()
  })

  test('branch fix B8: the start step needs both fleet.flow.create and fleet.flow.start', async () => {
    const cases: Array<[string[], boolean]> = [
      [[], true],
      [['fleet.flow.create'], true],
      [['fleet.flow.start'], true],
      [['fleet.flow.create', 'fleet.flow.start'], false],
      [['thread.publish', 'fleet.flow.create'], true],
    ]
    for (const [keys, disabled] of cases) {
      const { app } = await mount({ rows: [wt('r1')], keys })
      expect(app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(disabled)
      app.unmount()
    }
  })

  test('branch fix B8: the publish step follows thread.publish with the creator/own-row rule', async () => {
    const cases: Array<{ keys: string[]; userId: string; disabled: boolean; label: string }> = [
      { keys: [], userId: 'u', disabled: true, label: 'no keys' },
      { keys: ['fleet.flow.create', 'fleet.flow.start'], userId: 'u', disabled: true, label: 'flow keys do not publish' },
      { keys: ['thread.publish.own'], userId: 'u', disabled: false, label: 'creator with own key' },
      { keys: ['thread.publish.own'], userId: 'other', disabled: true, label: 'non-creator with own-only key' },
      { keys: ['thread.publish'], userId: 'u', disabled: false, label: 'creator with any-row key' },
      { keys: ['thread.publish'], userId: 'other', disabled: false, label: 'non-creator with any-row key' },
    ]
    for (const { keys, userId, disabled, label } of cases) {
      const { app, publish } = await mount({ rows: [wt('r1', { writtenPaths: ['spec.md'] })], keys, userId })
      const action = app.one('[data-testid="bundle-action"]')
      expect({ label, disabled: action?.props.disabled }).toEqual({ label, disabled })
      if (disabled) {
        await click(action)
        expect(publish).not.toHaveBeenCalled()
      }
      app.unmount()
    }
  })

  test('W-M3: the waiting note clears once the thread state moves on', async () => {
    const { app, setThread } = await mount({ rows: [wt('r1')], response: { id: 'request-1', permissionKey: 'fleet.flow.start', status: 'pending' } })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.one('[data-testid="bundle-waiting"]')).toBeDefined()

    setThread(thread([wt('r1')]))
    await settle()
    expect(app.one('[data-testid="bundle-waiting"]')).toBeDefined()

    setThread(thread([wt('r1', { handoff: { plan: null, run: { jobId: 'j9' } } as unknown as ThreadWorktreeDto['handoff'] })]))
    await settle()
    expect(app.one('[data-testid="bundle-waiting"]')).toBeUndefined()
    app.unmount()
  })

  test('W-M4: a started bundle records its flows, shows a started note and blocks a second Start while a flow is live', async () => {
    const flowRecords = Vue.ref<Array<{ id: string; state: string; repoId?: string }>>([])
    const flow = { id: 'f1', repoId: 'r1', state: 'APPROVED' }
    const recordCreated = jest.fn((created: { id: string; repoId: string; state: string }) => { flowRecords.value = [created, ...flowRecords.value] })
    const loadFlows = jest.fn(async () => undefined)
    const { app } = await mount({ rows: [wt('r1')], flowRecords, recordCreated, loadFlows, response: [flow] })
    expect(app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(false)

    await click(app.one('[data-testid="bundle-action"]'))

    expect(recordCreated).toHaveBeenCalledWith(flow)
    expect(loadFlows).not.toHaveBeenCalled()
    expect(app.one('[data-testid="bundle-started"]')).toBeDefined()
    expect(app.one('[data-testid="bundle-error"]')).toBeUndefined()
    // US-013: the started line replaces the disabled start control while the started flow is live.
    expect(app.one('[data-testid="bundle-action"]')).toBeUndefined()

    flowRecords.value = [{ ...flow, state: 'COMPLETED' }]
    await settle()
    expect(app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(false)
    expect(app.one('[data-testid="bundle-started"]')).toBeUndefined()
    app.unmount()
  })

  test('W-M4: an answer without flows falls back to reading the shared list; a live flow of another repository does not block', async () => {
    const loadFlows = jest.fn(async () => undefined)
    const { app } = await mount({ rows: [wt('r1')], loadFlows, response: {} })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(loadFlows).toHaveBeenCalledTimes(1)
    expect(app.one('[data-testid="bundle-error"]')).toBeUndefined()
    app.unmount()

    const other = Vue.ref([{ id: 'f9', repoId: 'elsewhere', state: 'RUNNING' }])
    const unrelated = await mount({ rows: [wt('r1')], flowRecords: other })
    expect(unrelated.app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(false)
    unrelated.app.unmount()
  })

  test('W-L3: a cap the API would refuse shows a message and disables Start, and the entered value is kept', async () => {
    const { app, post } = await mount({ rows: [wt('r1'), wt('r2')] })
    const [first] = app.find('input')
    const type = first.props.onInput as (event: unknown) => void
    for (const bad of ['', '0', '-1', '1001', '1.23456']) {
      type({ target: { value: bad } })
      await settle()
      expect(app.one('[data-testid="bundle-cap-error-r1"]')).toBeDefined()
      expect(app.one('[data-testid="bundle-cap-error-r2"]')).toBeUndefined()
      expect(app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(true)
    }
    await click(app.one('[data-testid="bundle-action"]'))
    expect(post).not.toHaveBeenCalled()

    type({ target: { value: '1000' } })
    await settle()
    expect(app.one('[data-testid="bundle-cap-error-r1"]')).toBeUndefined()
    expect(app.one('[data-testid="bundle-action"]')?.props.disabled).toBe(false)
    app.unmount()
  })
})

/** A stand-in for `document`, which the node test environment does not provide. */
function fakeDocument(): { activeElement: unknown } {
  const doc = { activeElement: null as unknown }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
  return doc
}

describe('US-013 ThreadSpecApprovalBar start contract', () => {
  const liveFlow = (id = 'f1') => ({ id, repoId: 'r1', state: 'RUNNING' })

  test('AC-6: a successful start emits started with the created flow ids', async () => {
    const flows = [liveFlow('f1'), liveFlow('f2')]
    const { app } = await mount({ rows: [wt('r1'), wt('r2')], response: flows })
    await click(app.one('[data-testid="bundle-action"]'))
    const started = app.emitted('started')
    expect(started).toHaveLength(1)
    expect(started[0]?.[0]).toEqual(['f1', 'f2'])
    app.unmount()
  })

  test('AC-6: a held start emits no started', async () => {
    const { app } = await mount({ response: { id: 'request-1', permissionKey: 'fleet.flow.start', status: 'pending' } })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.emitted('started')).toEqual([])
    app.unmount()
  })

  test('AC-6: a successful start whose shared flow list refresh fails still emits started', async () => {
    const loadFlows = jest.fn(async () => { throw new Error('flows read failed') })
    const { app } = await mount({ response: {}, loadFlows })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(loadFlows).toHaveBeenCalledTimes(1)
    const started = app.emitted('started')
    expect(started).toHaveLength(1)
    expect(started[0]?.[0]).toEqual([])
    // The start succeeded: the failed list refresh is not reported as a failed start.
    expect(app.one('[data-testid="bundle-error"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-7: with a running flow status the started line reads the short running text, not a disabled button', async () => {
    const flowRecords = Vue.ref<Array<{ id: string; state: string; repoId?: string }>>([])
    const recordCreated = jest.fn((created: { id: string; repoId?: string; state: string }) => { flowRecords.value = [created] })
    const { app } = await mount({ flowRecords, recordCreated, response: [liveFlow()], flowStatus: { kind: 'running' } })
    await click(app.one('[data-testid="bundle-action"]'))
    const line = app.one('[data-testid="bundle-started"]')
    expect(line).toBeDefined()
    expect(app.textOf(line as FakeNode)).toBe(enI18n().t('fleet.threads.flowStrip.short.running'))
    expect(app.one('[data-testid="bundle-action"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-7: an unknown flow status falls back to the bar\'s own started note', async () => {
    const flowRecords = Vue.ref<Array<{ id: string; state: string; repoId?: string }>>([])
    const recordCreated = jest.fn((created: { id: string; repoId?: string; state: string }) => { flowRecords.value = [created] })
    const { app } = await mount({ flowRecords, recordCreated, response: [liveFlow()], flowStatus: null })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.textOf(app.one('[data-testid="bundle-started"]') as FakeNode)).toBe(enI18n().t('fleet.threads.specPanel.bar.started'))
    app.unmount()
  })

  test('AC-8: focusStart focuses an enabled start control and returns true', async () => {
    const doc = fakeDocument()
    const { app } = await mount()
    const button = app.one('[data-testid="bundle-action"]') as FakeNode & { focus?: () => void }
    expect(button.props.disabled).toBe(false)
    button.focus = jest.fn(() => { doc.activeElement = button })
    const focusStart = app.exposed?.focusStart as (() => boolean) | undefined
    expect(typeof focusStart).toBe('function')
    expect(focusStart?.()).toBe(true)
    expect(doc.activeElement).toBe(button)
    expect(button.focus).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test('AC-9: focusStart on a disabled start control returns false and focuses nothing', async () => {
    const doc = fakeDocument()
    const { app } = await mount({ keys: [] })
    const button = app.one('[data-testid="bundle-action"]') as FakeNode & { focus?: () => void }
    expect(button.props.disabled).toBe(true)
    button.focus = jest.fn()
    const focusStart = app.exposed?.focusStart as (() => boolean) | undefined
    expect(focusStart?.()).toBe(false)
    expect(button.focus).not.toHaveBeenCalled()
    expect(doc.activeElement).toBeNull()
    app.unmount()
  })

  test('AC-16: focusStart returns false when no start control is rendered', async () => {
    const doc = fakeDocument()
    const flowRecords = Vue.ref<Array<{ id: string; state: string; repoId?: string }>>([])
    const recordCreated = jest.fn((created: { id: string; repoId?: string; state: string }) => { flowRecords.value = [created] })
    const { app } = await mount({ flowRecords, recordCreated, response: [liveFlow()], flowStatus: { kind: 'running' } })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.one('[data-testid="bundle-action"]')).toBeUndefined()
    const focusStart = app.exposed?.focusStart as (() => boolean) | undefined
    expect(focusStart?.()).toBe(false)
    expect(doc.activeElement).toBeNull()
    app.unmount()
  })

  test('US-013: focusStart returns false on the publish step, which offers no start control', async () => {
    fakeDocument()
    const { app } = await mount({ rows: [wt('r1', { writtenPaths: ['spec.md'] })] })
    expect(app.textOf(app.one('[data-testid="bundle-action"]') as FakeNode)).toBe('Publish specs')
    const focusStart = app.exposed?.focusStart as (() => boolean) | undefined
    expect(focusStart?.()).toBe(false)
    app.unmount()
  })

  test('B8: a started flow with new unpublished work restores the publish action', async () => {
    const flowRecords = Vue.ref<Array<{ id: string; state: string; repoId?: string }>>([])
    const recordCreated = jest.fn((created: { id: string; repoId?: string; state: string }) => { flowRecords.value = [created] })
    const rows = [wt('r1')]
    const { app, setThread } = await mount({
      rows, flowRecords, recordCreated, response: [liveFlow()], flowStatus: { kind: 'running' },
    })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.one('[data-testid="bundle-started"]')).toBeDefined()
    expect(app.one('[data-testid="bundle-action"]')).toBeUndefined()

    setThread(thread([wt('r1', { writtenPaths: ['spec.md'] })]))
    await settle()

    expect(app.one('[data-testid="bundle-started"]')).toBeUndefined()
    const publish = app.one('[data-testid="bundle-action"]')
    expect(publish).toBeDefined()
    expect(app.textOf(publish as FakeNode)).toBe('Publish specs')
    expect(publish?.props.disabled).toBe(false)
    app.unmount()
  })
})

describe('mock-publish: the approval bar and the mocks', () => {
  const line = (app: { one: (selector: string) => FakeNode | undefined }, id: string) => app.one(`[data-testid="${id}"]`)

  test('a changed mock alone asks for a publish, says why, and publishes that repository', async () => {
    const { app, publish } = await mount({ rows: [wt('r1', { mocksAhead: true }), wt('r2')] })
    expect(app.textOf(line(app, 'bundle-mocks-ahead-r1') as FakeNode)).toBe('An approved mock has changed since the last publish.')
    expect(line(app, 'bundle-mocks-ahead-r2')).toBeUndefined()
    expect(app.textOf(line(app, 'bundle-action') as FakeNode)).toBe('Publish specs')
    await click(line(app, 'bundle-action'))
    expect(publish.mock.calls.map(call => call[0])).toEqual(['r1'])
    app.unmount()
  })

  test.each([
    ['unsupported', 'The runner that published cannot write mocks. Update the runner, then publish again.'],
    ['fetch_failed', 'The runner could not fetch the approved mocks, so they were not committed. Publish again.'],
    ['checksum_mismatch', 'A mock did not match its stored checksum, so the mocks were not committed. Publish again.'],
    ['too_many_paths', 'This publish changes too many files to report at once, so the mocks were not committed. Publish again.'],
    ['unsafe_path', 'The mocks folder in the worktree is not a normal folder, so the mocks were not committed. Fix the folder, then publish again.'],
    ['not_committed', 'The repository ignores .nax/, so the mocks were not committed. Change the ignore rule, then publish again.'],
    ['write_failed', 'The runner could not write the mocks into the worktree, so they were not committed. Publish again.'],
  ])('%s shows its line, offers the start step and a secondary publish', async (reason, text) => {
    const { app, publish, post } = await mount({ rows: [wt('r1', { mockSkipReason: reason })] })
    expect(app.textOf(line(app, 'bundle-mock-skip-r1') as FakeNode)).toBe(text)
    expect(app.textOf(line(app, 'bundle-action') as FakeNode)).toBe('Approve & start flow')
    expect(line(app, 'bundle-action')?.props.disabled).toBe(false)
    const again = line(app, 'bundle-publish-again') as FakeNode
    expect(app.textOf(again)).toBe('Publish again')
    expect(again.props.variant).toBe('outline')
    expect(again.props.disabled).toBe(false)
    await click(again)
    expect(publish.mock.calls.map(call => call[0])).toEqual(['r1'])
    expect(post).not.toHaveBeenCalled()
    app.unmount()
  })

  test("one repository's skip does not change another's step, and Publish again publishes only the skipped one", async () => {
    const { app, publish, setThread } = await mount({ rows: [wt('r1', { mockSkipReason: 'fetch_failed' }), wt('r2', { writtenPaths: ['spec.md'] })] })
    expect(app.textOf(line(app, 'bundle-action') as FakeNode)).toBe('Publish specs')
    await click(line(app, 'bundle-action'))
    expect(publish.mock.calls.map(call => call[0])).toEqual(['r2'])
    setThread(thread([wt('r1', { mockSkipReason: 'fetch_failed' }), confirmedPublished('r2')]))
    await settle()
    expect(app.textOf(line(app, 'bundle-action') as FakeNode)).toBe('Approve & start flow')
    expect(line(app, 'bundle-mock-skip-r2')).toBeUndefined()
    await click(line(app, 'bundle-publish-again'))
    expect(publish.mock.calls.map(call => call[0])).toEqual(['r2', 'r1'])
    app.unmount()
  })

  test.each([
    ['the viewer may not publish', { keys: ['fleet.flow.create', 'fleet.flow.start'] }, 'You do not have the permission this step needs.'],
    ['the thread is archived', { archivedAt: '2026-12-19T10:00:00.000Z' }, 'This thread is archived, so its specs cannot be published or started.'],
  ])('Publish again is disabled with its reason when %s', async (_name, over: { keys?: string[]; archivedAt?: string }, reason) => {
    const rows = [wt('r1', { mockSkipReason: 'fetch_failed' })]
    const { app, publish } = await mount({ rows, keys: over.keys, thread: thread(rows, { archivedAt: over.archivedAt ?? null }) })
    const again = line(app, 'bundle-publish-again') as FakeNode
    expect(again.props.disabled).toBe(true)
    expect(again.props.title).toBe(reason)
    expect(app.textOf(app.one(`[id="${String(again.props['aria-describedby'])}"]`) as FakeNode)).toBe(reason)
    await click(again)
    expect(publish).not.toHaveBeenCalled()
    app.unmount()
  })

  test('on Publish, Publish again is offered for the skipped worktree the primary action does not cover', async () => {
    const { app, publish } = await mount({ rows: [wt('r1', { writtenPaths: ['spec.md'] }), wt('r2', { mockSkipReason: 'fetch_failed' })] })
    expect(app.textOf(line(app, 'bundle-action') as FakeNode)).toBe('Publish specs')
    const again = line(app, 'bundle-publish-again') as FakeNode
    expect(again.props.disabled).toBe(false)
    await click(again)
    expect(publish.mock.calls.map(call => call[0])).toEqual(['r2'])
    app.unmount()
  })

  test('Publish again is not offered when the primary Publish covers the only skipped worktree', async () => {
    const { app } = await mount({ rows: [wt('r1', { mockSkipReason: 'fetch_failed', writtenPaths: ['spec.md'] })] })
    expect(app.textOf(line(app, 'bundle-action') as FakeNode)).toBe('Publish specs')
    expect(line(app, 'bundle-publish-again')).toBeUndefined()
    expect(line(app, 'bundle-publish-again-reason')).toBeUndefined()
    app.unmount()
  })

  test('a live flow blocks Start and leaves Publish again available', async () => {
    const { app } = await mount({ rows: [wt('r1', { mockSkipReason: 'fetch_failed' })], flowRecords: Vue.ref([{ id: 'f', repoId: 'r1', state: 'RUNNING' }]) })
    expect(line(app, 'bundle-action')?.props.disabled).toBe(true)
    expect(line(app, 'bundle-publish-again')?.props.disabled).toBe(false)
    app.unmount()
  })

  test('a reason from a newer API shows the generic line, offers the start step and no secondary publish', async () => {
    const { app } = await mount({ rows: [wt('r1', { mockSkipReason: 'a_newer_reason' })] })
    expect(app.textOf(line(app, 'bundle-mock-skip-r1') as FakeNode)).toBe('The mocks were not committed at the last publish.')
    expect(app.textOf(line(app, 'bundle-action') as FakeNode)).toBe('Approve & start flow')
    expect(line(app, 'bundle-publish-again')).toBeUndefined()
    app.unmount()
  })

  test('a worktree with no mock change shows no mock line', async () => {
    const { app } = await mount()
    expect(line(app, 'bundle-mocks-ahead-r1')).toBeUndefined()
    expect(line(app, 'bundle-mock-skip-r1')).toBeUndefined()
    app.unmount()
  })
})

describe('mock-flow-checks: the approval bar and a spec with no mock', () => {
  const CHANGES = 'This spec changes UI, and no approved mock is committed with it.'
  const UNDECLARED = 'This spec does not say whether it changes UI, and no approved mock is committed with it.'
  const HINT = 'Publish an approved mock first, or start without one.'
  const PATH = '/projects/proj/threads/th/flow-bundles'
  const one = (app: { one: (selector: string) => FakeNode | undefined }, id: string) => app.one(`[data-testid="${id}"]`)
  const label = (app: Awaited<ReturnType<typeof mount>>['app']) => app.textOf(one(app, 'bundle-action') as FakeNode)

  test.each([
    ['changes', CHANGES],
    ['undeclared', UNDECLARED],
  ])('a %s gap says so, offers Start anyway and sends the acknowledgement', async (uiMockGap, sentence) => {
    const { app, post } = await mount({ rows: [wt('r1', { uiMockGap })] })
    expect(app.textOf(one(app, 'bundle-mock-gap-r1') as FakeNode)).toBe(sentence)
    expect(app.textOf(one(app, 'bundle-mock-gap-hint') as FakeNode)).toBe(HINT)
    expect(label(app)).toBe('Start anyway')
    await click(one(app, 'bundle-action'))
    expect(post.mock.calls).toEqual([[PATH, expect.objectContaining({ ackNoMock: true })]])
    app.unmount()
  })

  test.each([[null], ['a_newer_gap']])('gap %s shows no notice and leaves the label and the body as before', async (uiMockGap) => {
    const { app, post } = await mount({ rows: [wt('r1', { uiMockGap })] })
    expect(one(app, 'bundle-mock-gap-r1')).toBeUndefined()
    expect(one(app, 'bundle-mock-gap-hint')).toBeUndefined()
    expect(label(app)).toBe('Approve & start flow')
    await click(one(app, 'bundle-action'))
    expect(post.mock.calls[0]?.[1]).not.toHaveProperty('ackNoMock')
    app.unmount()
  })

  test('one of two worktrees with a gap is named alone, and the one start acknowledges it', async () => {
    const { app, post } = await mount({ rows: [wt('r1'), wt('r2', { uiMockGap: 'undeclared' })] })
    expect(one(app, 'bundle-mock-gap-r1')).toBeUndefined()
    expect(app.textOf(one(app, 'bundle-mock-gap-r2') as FakeNode)).toBe(UNDECLARED)
    expect(app.find('[data-testid="bundle-mock-gap-hint"]')).toHaveLength(1)
    expect(label(app)).toBe('Start anyway')
    await click(one(app, 'bundle-action'))
    expect(post.mock.calls[0]?.[1]).toHaveProperty('ackNoMock', true)
    app.unmount()
  })

  test('a gap of a worktree the start leaves out changes nothing', async () => {
    const { app, post } = await mount({ rows: [wt('r1'), wt('hidden', { latestSpecVersion: null, uiMockGap: 'changes' })] })
    expect(label(app)).toBe('Approve & start flow')
    await click(one(app, 'bundle-action'))
    expect(post.mock.calls[0]?.[1]).not.toHaveProperty('ackNoMock')
    app.unmount()
  })

  test('the publish step shows no notice and keeps its label', async () => {
    const { app } = await mount({ rows: [wt('r1', { uiMockGap: 'changes', writtenPaths: ['spec.md'] })] })
    expect(label(app)).toBe('Publish specs')
    expect(one(app, 'bundle-mock-gap-r1')).toBeUndefined()
    expect(one(app, 'bundle-mock-gap-hint')).toBeUndefined()
    app.unmount()
  })

  const SITUATIONS: Array<[string, MountOptions]> = [
    ['a start that is allowed', {}],
    ['no permission', { keys: [] }],
    ['a live flow', { flowRecords: Vue.ref([{ id: 'f', repoId: 'r1', state: 'RUNNING' }]) }],
  ]
  test.each(SITUATIONS)('no gap value changes whether Start is disabled: %s', async (_name, over) => {
    const disabled: unknown[] = []
    for (const uiMockGap of [null, 'changes', 'undeclared', 'a_newer_gap']) {
      const { app } = await mount({ ...over, rows: [wt('r1', { uiMockGap })] })
      disabled.push(one(app, 'bundle-action')?.props.disabled)
      app.unmount()
    }
    expect(new Set(disabled).size).toBe(1)
  })
})

describe('#765: the approval bar and a published spec that does not name a committed mock', () => {
  const NOTICE = 'An approved mock is committed, and the published spec does not name its path.'
  const HINT = 'Ask the agent to name it in each story it covers, then publish again.'
  const PATHS = ['.nax/features/f/mocks/inbox-empty.html', '.nax/features/f/mocks/inbox.html']
  const one = (app: { one: (selector: string) => FakeNode | undefined }, id: string) => app.one(`[data-testid="${id}"]`)

  test('says so with the paths at the Start step, and changes neither the label nor the body', async () => {
    const { app, post } = await mount({ rows: [wt('r1', { mockRefsUnnamed: PATHS }), wt('r2')] })
    const text = app.textOf(one(app, 'bundle-mock-unnamed-r1') as FakeNode)
    expect(text).toContain(NOTICE)
    expect(text).toContain(PATHS.join(', '))
    expect(one(app, 'bundle-mock-unnamed-r2')).toBeUndefined()
    expect(app.textOf(one(app, 'bundle-mock-unnamed-hint') as FakeNode)).toBe(HINT)
    expect(app.textOf(one(app, 'bundle-action') as FakeNode)).toBe('Approve & start flow')
    expect((one(app, 'bundle-action') as FakeNode).props.disabled).toBeFalsy()
    await click(one(app, 'bundle-action'))
    const plain = await mount({ rows: [wt('r1'), wt('r2')] })
    await click(one(plain.app, 'bundle-action'))
    expect(post.mock.calls[0]).toEqual(plain.post.mock.calls[0])
    plain.app.unmount()
    app.unmount()
  })

  test.each([[[] as string[]], [undefined]])('no notice for %s', async (mockRefsUnnamed) => {
    const { app } = await mount({ rows: [wt('r1', mockRefsUnnamed === undefined ? {} : { mockRefsUnnamed })] })
    expect(one(app, 'bundle-mock-unnamed-r1')).toBeUndefined()
    expect(one(app, 'bundle-mock-unnamed-hint')).toBeUndefined()
    app.unmount()
  })

  test('no notice at the Publish step: the published spec is about to be replaced', async () => {
    const { app } = await mount({ rows: [wt('r1', { mockRefsUnnamed: PATHS, writtenPaths: ['spec.md'] })] })
    expect(one(app, 'bundle-mock-unnamed-r1')).toBeUndefined()
    expect(one(app, 'bundle-mock-unnamed-hint')).toBeUndefined()
    app.unmount()
  })
})
