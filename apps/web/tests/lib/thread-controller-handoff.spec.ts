import { describe, expect, jest, test } from '@jest/globals'
import { ApiError } from '~/composables/useApi'
import { createThreadController, type ThreadController } from '~/lib/thread-controller'
import type { ThreadDetailDto } from '~/lib/thread-types'

const THREAD_PATH = '/projects/web/threads/th1'

const thread = (overrides: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 'th1',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'f1',
  title: 'Plan the auth flow',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/f1/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  ...overrides,
})

interface Harness {
  ctl: ThreadController
  get: jest.Mock
  post: jest.Mock
}

/** A controller over a fake API; the stream and timers are inert because the actions never use them. */
function makeHarness(over: { get?: jest.Mock; post?: jest.Mock } = {}): Harness {
  const get = over.get ?? jest.fn(async () => thread())
  const post = over.post ?? jest.fn(async () => ({}))
  const ctl = createThreadController({
    api: { get, post, patch: jest.fn() },
    slug: 'web',
    threadId: 'th1',
    openStream: () => ({ close: () => undefined }),
    setTimer: () => null,
    clearTimer: () => undefined,
    now: () => 0,
  })
  return { ctl, get, post }
}

describe('US-002 thread-controller handoff actions', () => {
  // thread-grow-in-place US-014: an action addresses the worktree by its repository (the FleetRepo id), so every body
  // carries the `repoId` the row posted. A publish without the PR switch sends the repository alone.
  test('US-011 AC-11: publish(repoId) posts that repository and nothing else to the publish route', async () => {
    const h = makeHarness()

    await h.ctl.publish('r1')

    expect(h.post).toHaveBeenCalledWith('/projects/web/threads/th1/publish', { repoId: 'r1' })
  })

  test('US-011 AC-10: publish(repoId, true) posts openPr with that repository', async () => {
    const h = makeHarness()

    await h.ctl.publish('r1', true)

    expect(h.post).toHaveBeenCalledWith('/projects/web/threads/th1/publish', { repoId: 'r1', openPr: true })
  })

  test('US-002 AC-2: publish(repoId) resolves ok and reloads the thread into the controller ref', async () => {
    const reloaded = thread({ worktrees: [{ id: 'tw1', specPublished: true, publishedSha: 'abc123' }] })
    const get = jest.fn(async (path: string) => {
      if (path === THREAD_PATH) return reloaded
      throw new Error(`unexpected path ${path}`)
    })
    const h = makeHarness({ get, post: jest.fn(async () => ({ jobId: 'j1' })) })

    const result = await h.ctl.publish('r1')

    // Branch fix B4: the dispatched PUBLISH job travels with the result, so the approval bar can wait for that very
    // job's outcome and for it to cease being the thread's active job.
    expect(result).toEqual({ ok: true, publishJobId: 'j1' })
    expect(h.ctl.thread.value).toEqual(reloaded)
    expect(get).toHaveBeenCalledWith(THREAD_PATH)
  })

  test('branch fix B4: publish(repoId) reports no job id when the route steered the publish into a live session', async () => {
    const h = makeHarness({ post: jest.fn(async () => ({ jobId: null })) })

    const result = await h.ctl.publish('r1')

    expect(result).toEqual({ ok: true, publishJobId: null })
  })

  test('branch fix B4: publish(repoId) reports a pending publish approval without reloading the thread', async () => {
    const get = jest.fn(async () => thread())
    const post = jest.fn(async () => ({ id: 'req-1', permissionKey: 'thread.publish', status: 'pending' }))
    const h = makeHarness({ get, post })

    const result = await h.ctl.publish('r1')

    expect(result).toEqual({ ok: false, pendingApproval: 'req-1' })
    expect(get).not.toHaveBeenCalled()
  })

  test.each([
    ['discard', 'thread.discard', (h: Harness) => h.ctl.discard('r1')],
    ['plan', 'thread.plan', (h: Harness) => h.ctl.plan('r1', { feature: 'f1' } as never)],
    ['run', 'thread.run', (h: Harness) => h.ctl.run('r1', { feature: 'f1' } as never)],
  ])('W-M1: a held %s reports pendingApproval without reloading, and another key is not mistaken for it', async (_name, key, act) => {
    const get = jest.fn(async () => thread())
    const held = makeHarness({ get, post: jest.fn(async () => ({ id: 'req-9', permissionKey: key, status: 'pending' })) })

    expect(await act(held)).toEqual({ ok: false, pendingApproval: 'req-9' })
    expect(get).not.toHaveBeenCalled()

    const other = makeHarness({ get, post: jest.fn(async () => ({ id: 'req-9', permissionKey: 'thread.stop', status: 'pending' })) })
    expect(await act(other)).toEqual({ ok: true })
    expect(get).toHaveBeenCalledTimes(1)
  })

  test('US-002 AC-3: discard(repoId) posts that repository to the discard route', async () => {
    const h = makeHarness()

    await h.ctl.discard('r1')

    expect(h.post).toHaveBeenCalledWith('/projects/web/threads/th1/discard', { repoId: 'r1' })
  })

  test('US-002 AC-4: plan(repoId, body) posts its body with that repository to the plan route', async () => {
    const h = makeHarness()

    await h.ctl.plan('r1', { maxCostUsd: 5 })

    expect(h.post).toHaveBeenCalledWith('/projects/web/threads/th1/plan', { maxCostUsd: 5, repoId: 'r1' })
  })

  test('US-002 AC-5: run(repoId, body) posts its body with that repository to the run route', async () => {
    const h = makeHarness()

    await h.ctl.run('r1', { maxCostUsd: 2, bashMode: 'gated' })

    expect(h.post).toHaveBeenCalledWith('/projects/web/threads/th1/run', { maxCostUsd: 2, bashMode: 'gated', repoId: 'r1' })
  })

  test('US-014: the four action bodies address the requested worktree, not the thread', async () => {
    const h = makeHarness()

    await h.ctl.publish('r2')
    await h.ctl.discard('r2')
    await h.ctl.plan('r2', { maxCostUsd: 5 })
    await h.ctl.run('r2', { maxCostUsd: 5 })

    expect(h.post).toHaveBeenNthCalledWith(1, '/projects/web/threads/th1/publish', { repoId: 'r2' })
    expect(h.post).toHaveBeenNthCalledWith(2, '/projects/web/threads/th1/discard', { repoId: 'r2' })
    expect(h.post).toHaveBeenNthCalledWith(3, '/projects/web/threads/th1/plan', { maxCostUsd: 5, repoId: 'r2' })
    expect(h.post).toHaveBeenNthCalledWith(4, '/projects/web/threads/th1/run', { maxCostUsd: 5, repoId: 'r2' })
  })

  test('US-002 AC-6: plan() whose post rejects with a 409 resolves ok false with that same error instance', async () => {
    const conflict = new ApiError(409, 'fleet.runnerOffline')
    const h = makeHarness({ post: jest.fn(async () => { throw conflict }) })

    const result = await h.ctl.plan('r1', { maxCostUsd: 5 })

    expect(result.ok).toBe(false)
    expect(result.error).toBe(conflict)
  })

  test('US-002 AC-7: reloadThread() GETs the thread and sets the controller ref to it', async () => {
    const fresh = thread({ feature: 'renamed' })
    const get = jest.fn(async () => fresh)
    const h = makeHarness({ get })

    await h.ctl.reloadThread()

    expect(get).toHaveBeenCalledWith(THREAD_PATH)
    expect(h.ctl.thread.value).toEqual(fresh)
  })
})
