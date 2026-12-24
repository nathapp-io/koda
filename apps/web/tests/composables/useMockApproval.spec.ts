import { describe, expect, jest, test } from '@jest/globals'
import { enI18n } from '../helpers/fleet-harness'
import { nextTick, ref } from 'vue'
import { loadSourceModule, mountSetup, webFile } from '../helpers/mount-sfc'
import { permissionSet } from '~/lib/permissions'
import type { MockApproval } from '~/composables/useMockApproval'
import type { MockRights } from '~/composables/useMockRights'
import { projectMockApi, type MockApi } from '~/lib/mock-api'

const approvalFile = webFile('composables', 'useMockApproval.ts')
const rightsFile = webFile('composables', 'useMockRights.ts')
const PATH = '/projects/acme/mocks/m1/approval'
const held = { id: 'req7', permissionKey: 'mock.approve', status: 'pending' }

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}

function setup() {
  const put = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({ id: 'm1' }))
  const remove = jest.fn(async (_path: string): Promise<unknown> => ({ id: 'm1' }))
  const reload = jest.fn(async () => undefined)
  const module = loadSourceModule(approvalFile, { useI18n: enI18n, useApi: () => ({ $api: { put, delete: remove } }) })
  const make = module.useMockApproval as (api: MockApi, mockId: string, reload: () => unknown) => MockApproval
  return { approval: make(projectMockApi('acme', 'th1'), 'm1', reload), put, remove, reload }
}

describe('useMockApproval', () => {
  test('approves a version and reloads', async () => {
    const { approval, put, reload } = setup()
    await approval.approve(3)
    expect(put).toHaveBeenCalledWith(PATH, { version: 3 })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(approval.heldRequestId.value).toBeNull()
    expect(approval.error.value).toBeNull()
    expect(approval.busy.value).toBe(false)
  })

  test('withdraws and reloads', async () => {
    const { approval, remove, reload } = setup()
    await expect(approval.withdraw(3)).resolves.toBe(true)
    expect(remove).toHaveBeenCalledWith(`${PATH}?version=3`)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test('keeps the request of a held withdrawal and reloads nothing', async () => {
    const { approval, remove, reload } = setup()
    remove.mockResolvedValueOnce(held)
    await expect(approval.withdraw(3)).resolves.toBe(false)
    expect(approval.heldRequestId.value).toBe('req7')
    expect(reload).not.toHaveBeenCalled()
  })

  test('stays busy until the mock has been read again', async () => {
    const { approval, reload } = setup()
    let release: () => void = () => undefined
    reload.mockImplementationOnce(() => new Promise<undefined>((resolve) => { release = () => resolve(undefined) }))
    const change = approval.approve(3)
    await flush()
    expect(approval.busy.value).toBe(true)
    release()
    await expect(change).resolves.toBe(true)
    expect(approval.busy.value).toBe(false)
  })

  test('keeps the request of a held answer and reloads nothing', async () => {
    const { approval, put, reload } = setup()
    put.mockResolvedValueOnce(held)
    await approval.approve(3)
    expect(approval.heldRequestId.value).toBe('req7')
    expect(reload).not.toHaveBeenCalled()
  })

  test('shows a refusal\'s message, reads the mock again, and clears it on the next try', async () => {
    const { approval, remove, reload } = setup()
    remove.mockRejectedValueOnce(new Error('The approved version of this mock has changed'))
    await approval.withdraw(3)
    expect(approval.error.value).toBe('The approved version of this mock has changed')
    expect(reload).toHaveBeenCalledTimes(1)
    expect(approval.busy.value).toBe(false)
    await approval.withdraw(3)
    expect(approval.error.value).toBeNull()
  })

  test('sends one change at a time', async () => {
    const { approval, put, remove } = setup()
    let release: (value: unknown) => void = () => undefined
    put.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const first = approval.approve(3)
    expect(approval.busy.value).toBe(true)
    await approval.approve(2)
    await approval.withdraw(3)
    release({})
    await first
    expect(put).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
  })
})

describe('useMockRights: approve and manage', () => {
  async function rights(keys: string[], thread: { createdById: string; createdByType?: string } = { createdById: 'u1' }) {
    const get = jest.fn(async (_path: string): Promise<unknown> => thread)
    const module = loadSourceModule(rightsFile, {
      useApi: () => ({ $api: { get } }),
      useAuth: () => ({ user: ref({ id: 'u1' }) }),
      useProjectPermissions: () => ({ permissions: ref(permissionSet(keys)) }),
    })
    const make = module.useMockRights as (slug: string, threadId: unknown) => MockRights
    let result: MockRights | undefined
    const app = mountSetup(() => { result = make('acme', ref('th1')) })
    await flush()
    app.unmount()
    if (!result) throw new Error('not mounted')
    return { result, get }
  }
  const values = (r: MockRights) => [r.canApprove.value, r.canManage.value, r.canSend.value]

  test('any-row keys need no thread read', async () => {
    const { result, get } = await rights(['mock.approve', 'mock.manage', 'thread.message.send'], { createdById: 'u2' })
    expect(values(result)).toEqual([true, true, true])
    expect(get).not.toHaveBeenCalled()
  })

  const own = ['mock.approve.own', 'mock.manage.own', 'thread.message.send.own']

  test('own-row keys on the viewer\'s own thread, with one thread read for all three', async () => {
    const { result, get } = await rights(own, { createdById: 'u1', createdByType: 'USER' })
    expect(values(result)).toEqual([true, true, true])
    expect(get).toHaveBeenCalledTimes(1)
  })

  test.each([
    ['another person\'s thread', { createdById: 'u2', createdByType: 'USER' }],
    ['a thread an agent created', { createdById: 'u1', createdByType: 'AGENT' }],
  ])('own-row keys give nothing on %s', async (_name, thread) => {
    const { result } = await rights(own, thread)
    expect(values(result)).toEqual([false, false, false])
  })

  test('no key, no right', async () => {
    const { result, get } = await rights(['mock.read'])
    expect(values(result)).toEqual([false, false, false])
    expect(get).not.toHaveBeenCalled()
  })
})

describe('useMockRights: the live worktrees', () => {
  const worktree = (repoId: string, repo: string | null, removedAt: string | null = null) => ({ repoId, repo, removedAt })
  const thread = {
    createdById: 'u2',
    worktrees: [worktree('r1', 'acme/api'), worktree('r2', 'acme/old', '2026-12-01T00:00:00.000Z'), worktree('r3', null)],
  }
  const LIVE = [{ repoId: 'r1', name: 'acme/api' }, { repoId: 'r3', name: 'r3' }]

  async function read(keys: string[], targeted: boolean | undefined, answer: () => Promise<unknown> = async () => thread) {
    const get = jest.fn(async (_path: string): Promise<unknown> => answer())
    const module = loadSourceModule(rightsFile, {
      useApi: () => ({ $api: { get } }),
      useAuth: () => ({ user: ref({ id: 'u1' }) }),
      useProjectPermissions: () => ({ permissions: ref(permissionSet(keys)) }),
    })
    const make = module.useMockRights as (slug: string, threadId: unknown, targeted?: unknown) => MockRights
    let result: MockRights | undefined
    const app = mountSetup(() => { result = make('acme', ref('th1'), targeted === undefined ? undefined : ref(targeted)) })
    await flush()
    app.unmount()
    if (!result) throw new Error('not mounted')
    return { repos: result.liveRepos.value, get }
  }

  test.each([
    ['a manager on any thread', ['mock.manage'], false],
    ['a reader of an aimed mock', ['mock.read'], true],
    ['an own-row holder', ['mock.manage.own'], false],
  ])('lists them for %s with one thread read', async (_name, keys, targeted) => {
    const { repos, get } = await read(keys, targeted)
    expect(repos).toEqual(LIVE)
    expect(get.mock.calls).toEqual([['/projects/acme/threads/th1']])
  })

  test('reads nothing for a reader of a mock on the default', async () => {
    const { repos, get } = await read(['mock.read'], false)
    expect(repos).toEqual([])
    expect(get).not.toHaveBeenCalled()
  })

  test('lists none when the thread cannot be read', async () => {
    const { repos } = await read(['mock.manage'], false, async () => { throw new Error('Forbidden') })
    expect(repos).toEqual([])
  })
})

describe('useMockRights: reading the repositories again', () => {
  const worktree = (repoId: string) => ({ repoId, repo: `acme/${repoId}`, removedAt: null })

  async function managing() {
    const get = jest.fn(async (_path: string): Promise<unknown> => ({ createdById: 'u1', worktrees: [worktree('a'), worktree('b')] }))
    const module = loadSourceModule(rightsFile, {
      useApi: () => ({ $api: { get } }),
      useAuth: () => ({ user: ref({ id: 'u1' }) }),
      useProjectPermissions: () => ({ permissions: ref(permissionSet(['mock.manage'])) }),
    })
    const make = module.useMockRights as (slug: string, threadId: unknown, targeted: unknown) => MockRights
    let result: MockRights | undefined
    const app = mountSetup(() => { result = make('acme', ref('th1'), ref(false)) })
    await flush()
    if (!result) throw new Error('not mounted')
    return { rights: result, get, app }
  }

  test('reloadRepos reads the thread once more', async () => {
    const { rights, get, app } = await managing()
    get.mockResolvedValueOnce({ createdById: 'u1', worktrees: [worktree('a')] })
    await rights.reloadRepos()
    expect(get).toHaveBeenCalledTimes(2)
    expect(rights.liveRepos.value.map(repo => repo.repoId)).toEqual(['a'])
    app.unmount()
  })

  test('a failed read keeps the repositories of the last one', async () => {
    const { rights, get, app } = await managing()
    get.mockRejectedValueOnce(new Error('offline'))
    await rights.reloadRepos()
    expect(rights.liveRepos.value.map(repo => repo.repoId)).toEqual(['a', 'b'])
    app.unmount()
  })
})
