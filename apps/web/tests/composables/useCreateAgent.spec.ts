import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { join } from 'path'

const composablePath = join(__dirname, '../..', 'composables', 'useCreateAgent.ts')
const input = { name: 'Bot', slug: 'bot', grants: [{ projectId: 'P1', roleKey: 'developer' }, { projectId: 'P2', roleKey: 'developer' }] }
const agent = { id: 'a1', slug: 'bot', name: 'Bot' }
const account = { apiKey: 'k', agent }
const request = (permissionKey: string) => ({ id: `apr-${permissionKey}`, permissionKey, status: 'pending' })

type Post = (...args: unknown[]) => Promise<unknown>
function install(post: Post) {
  const bindingCreate = jest.fn(async (body: unknown) => post('/role-bindings', body))
  ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: { post } })
  ;(globalThis as Record<string, unknown>).useRoleBindings = () => ({ create: bindingCreate })
  return bindingCreate
}
afterEach(() => {
  delete (globalThis as Record<string, unknown>).useApi
  delete (globalThis as Record<string, unknown>).useRoleBindings
})
async function fresh() {
  jest.resetModules()
  return import(composablePath)
}

describe('useCreateAgent', () => {
  test('AC-1: posts only name and slug to create agent', async () => {
    const post = jest.fn(async () => account)
    install(post)
    const { useCreateAgent } = await fresh()
    await useCreateAgent().create({ ...input, grants: [] })
    expect(post).toHaveBeenCalledWith('/agents', { name: 'Bot', slug: 'bot' })
  })

  test('AC-2: returns the pending agent-create request', async () => {
    const approval = request('agent.create')
    install(jest.fn(async () => approval))
    const { useCreateAgent } = await fresh()
    await expect(useCreateAgent().create(input)).resolves.toEqual({ kind: 'pending', request: approval })
  })

  test('AC-3: pending account creation does not attempt any grants', async () => {
    const post = jest.fn(async () => request('agent.create'))
    const bindingCreate = install(post)
    const { useCreateAgent } = await fresh()
    await useCreateAgent().create(input)
    expect(bindingCreate).not.toHaveBeenCalled()
    expect(post).toHaveBeenCalledTimes(1)
  })

  test('AC-4: waits for each grant before starting the next, in input order', async () => {
    let resolveFirst!: (value: unknown) => void
    const firstAnswer = new Promise<unknown>((resolve) => { resolveFirst = resolve })
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve })
    let markSecondStarted!: () => void
    const secondStarted = new Promise<void>((resolve) => { markSecondStarted = resolve })
    const post = jest.fn(async (path: unknown, body?: unknown) => {
      if (path === '/agents') return account
      const projectId = (body as { projectId: string }).projectId
      if (projectId === 'P1') {
        markFirstStarted()
        return firstAnswer
      }
      markSecondStarted()
      return { id: 'b2' }
    })
    install(post)
    const { useCreateAgent } = await fresh()
    const creation = useCreateAgent().create(input)

    await firstStarted
    expect(post).toHaveBeenCalledTimes(2)
    expect(post).toHaveBeenNthCalledWith(2, '/role-bindings', { principalType: 'AGENT', principalId: 'a1', roleKey: 'developer', projectId: 'P1' })

    resolveFirst({ id: 'b1' })
    await secondStarted
    expect(post).toHaveBeenCalledTimes(3)
    expect(post).toHaveBeenNthCalledWith(3, '/role-bindings', { principalType: 'AGENT', principalId: 'a1', roleKey: 'developer', projectId: 'P2' })
    await expect(creation).resolves.toEqual({ kind: 'created', apiKey: 'k', agent, grants: [
      { projectId: 'P1', kind: 'bound' }, { projectId: 'P2', kind: 'bound' },
    ] })
  })

  test('AC-5: continues to later grants after a rejection', async () => {
    const post = jest.fn(async (path: unknown) => {
      if (path === '/agents') return account
      if (post.mock.calls.filter(([calledPath]) => calledPath === '/role-bindings').length === 1) throw new Error('denied')
      return { id: 'b2' }
    })
    install(post)
    const { useCreateAgent } = await fresh()
    await useCreateAgent().create(input)
    expect(post.mock.calls.filter(([path]) => path === '/role-bindings')).toHaveLength(2)
  })

  test('AC-6: records rejected grant with extractApiError message', async () => {
    const error = new Error('permission denied')
    const post = jest.fn(async (path: unknown) => {
      if (path === '/agents') return account
      if (post.mock.calls.filter(([calledPath]) => calledPath === '/role-bindings').length === 1) throw error
      return { id: 'b2' }
    })
    install(post)
    const { useCreateAgent } = await fresh()
    const result = await useCreateAgent().create(input)
    expect(result).toEqual({ kind: 'created', apiKey: 'k', agent, grants: [
      { projectId: 'P1', kind: 'failed', message: 'permission denied' },
      { projectId: 'P2', kind: 'bound' },
    ] })
  })

  for (const permissionKey of ['role.binding.manage', 'role.binding.global', 'role.binding.owner']) {
    test(`AC approval: ${permissionKey} grant request is pending`, async () => {
      const approval = request(permissionKey)
      const post = jest.fn(async (path: unknown) => path === '/agents' ? account : approval)
      install(post)
      const { useCreateAgent } = await fresh()
      const result = await useCreateAgent().create({ ...input, grants: [input.grants[0]] })
      expect(result).toEqual({ kind: 'created', apiKey: 'k', agent, grants: [{ projectId: 'P1', kind: 'pending' }] })
    })
  }

  test('AC-9: returns created account and both bound grant outcomes', async () => {
    const post = jest.fn(async (path: unknown) => path === '/agents' ? account : { id: 'binding' })
    install(post)
    const { useCreateAgent } = await fresh()
    await expect(useCreateAgent().create(input)).resolves.toEqual({ kind: 'created', apiKey: 'k', agent, grants: [
      { projectId: 'P1', kind: 'bound' }, { projectId: 'P2', kind: 'bound' },
    ] })
  })

  test('AC-10: propagates the original agent-create error', async () => {
    const error = new Error('offline')
    install(jest.fn(async () => { throw error }))
    const { useCreateAgent } = await fresh()
    await expect(useCreateAgent().create(input)).rejects.toBe(error)
  })
})
