/**
 * The named-secret composables. Every write sends the identity proof beside the route's own fields,
 * and no row the composable stores or returns carries a value.
 */
import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import { join } from 'path'

const composablePath = join(__dirname, '../..', 'composables', 'useSecrets.ts')

const row = (over: Record<string, unknown> = {}) => ({
  id: 's1', scope: 'GLOBAL', projectId: null, repoId: null, name: 'API_TOKEN', level: 'LOW',
  deliveries: ['JOB_VARIABLE'], version: 1, storeId: 'main', disabled: false, createdById: 'u1',
  updatedById: 'u1', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', ...over,
})
const pageOf = (records: unknown[], over: Record<string, unknown> = {}) =>
  ({ records, total: records.length, current: 1, size: 100, hasNext: false, hasPrev: false, ...over })
const proof = { password: 'proof-password' }
const SENTINEL = 'sentinel-secret-value-9f3a'

function withApi(api: Record<string, jest.Mock>): void {
  (globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
}

describe('useSecrets', () => {
  beforeEach(() => { (globalThis as Record<string, unknown>).useApi = undefined })

  test('load asks for one page of 100 global secrets and keeps the rows and the pager flags', async () => {
    const get = jest.fn(async () => pageOf([row()], { hasNext: true, total: 120 }))
    withApi({ get })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'global' })

    expect(store.secrets.value).toEqual([])
    expect(store.current.value).toBe(1)
    await store.load()

    expect(get).toHaveBeenCalledWith('/fleet/secrets', { query: { size: '100' } })
    expect(store.secrets.value).toEqual([row()])
    expect(store.total.value).toBe(120)
    expect(store.hasNext.value).toBe(true)
    expect(store.hasPrev.value).toBe(false)
    expect(store.pending.value).toBe(false)
  })

  test('load(page) reaches later pages and a plain reload stays on the page', async () => {
    const get = jest.fn(async () => pageOf([row({ id: 's101' })], { current: 2, hasPrev: true, total: 101 }))
    withApi({ get })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'global' })

    await store.load(2)
    await store.load()

    expect(get).toHaveBeenNthCalledWith(1, '/fleet/secrets', { query: { size: '100', current: '2' } })
    expect(get).toHaveBeenNthCalledWith(2, '/fleet/secrets', { query: { size: '100', current: '2' } })
    expect(store.current.value).toBe(2)
    expect(store.hasPrev.value).toBe(true)
  })

  test('a project scope uses the project route with the slug as one path segment', async () => {
    const get = jest.fn(async () => pageOf([]))
    const patch = jest.fn(async () => row())
    withApi({ get, patch })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'project', slug: 'a/b' })

    await store.load()
    await store.rotate('s/1', SENTINEL, proof)

    expect(get).toHaveBeenCalledWith('/projects/a%2Fb/secrets', { query: { size: '100' } })
    expect(patch).toHaveBeenCalledWith('/projects/a%2Fb/secrets/s%2F1', { value: SENTINEL, ...proof })
  })

  test('a failed load rethrows the error untouched, keeps the rows and clears pending', async () => {
    const failure = new Error('refused')
    const get = jest.fn<() => Promise<unknown>>().mockResolvedValueOnce(pageOf([row()])).mockRejectedValueOnce(failure)
    withApi({ get })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'global' })
    await store.load()

    await expect(store.load()).rejects.toBe(failure)

    expect(store.secrets.value).toEqual([row()])
    expect(store.pending.value).toBe(false)
  })

  test('create posts the fields beside the proof and appends the returned row', async () => {
    const created = row({ id: 's2', name: 'OTHER' })
    const post = jest.fn(async () => created)
    withApi({ get: jest.fn(async () => pageOf([row()])), post })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'global' })
    await store.load()

    const result = await store.create(
      { name: 'OTHER', level: 'LOW', value: SENTINEL, deliveries: ['JOB_VARIABLE'] },
      proof,
    )

    expect(post).toHaveBeenCalledWith('/fleet/secrets', {
      name: 'OTHER', level: 'LOW', value: SENTINEL, deliveries: ['JOB_VARIABLE'], password: 'proof-password',
    })
    expect(result).toEqual(created)
    expect(store.secrets.value).toEqual([row(), created])
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
    expect(JSON.stringify(store.secrets.value)).not.toContain(SENTINEL)
  })

  test('create sends repoId only when it has one', async () => {
    const post = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>(async () => row())
    withApi({ post })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'project', slug: 'koda' })
    const input = { name: 'API_TOKEN', level: 'STANDARD', value: SENTINEL, deliveries: [] }

    await store.create({ ...input, repoId: 'r1' }, proof)
    await store.create(input, proof)

    expect(post).toHaveBeenNthCalledWith(1, '/projects/koda/secrets', { ...input, repoId: 'r1', ...proof })
    expect(post.mock.calls[1][1]).not.toHaveProperty('repoId')
  })

  test('the route fields win over proof fields of the same name', async () => {
    const post = jest.fn(async () => row())
    const patch = jest.fn(async () => row())
    withApi({ post, patch })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'project', slug: 'koda' })
    const clashing = {
      ...proof, name: 'x', level: 'x', value: 'x', deliveries: 'x', repoId: 'x', disabled: 'x',
    }
    const input = { name: 'API_TOKEN', level: 'LOW', value: SENTINEL, deliveries: [], repoId: 'r1' }

    await store.create(input, clashing)
    await store.rotate('s1', SENTINEL, clashing)
    await store.setDisabled('s1', true, clashing)
    await store.setDeliveries('s1', ['JOB_VARIABLE'], clashing)
    await store.moveToRepo('s1', 'r2', clashing)

    expect(post).toHaveBeenCalledWith('/projects/koda/secrets', { ...clashing, ...input })
    expect(patch).toHaveBeenNthCalledWith(1, '/projects/koda/secrets/s1', { ...clashing, value: SENTINEL })
    expect(patch).toHaveBeenNthCalledWith(2, '/projects/koda/secrets/s1', { ...clashing, disabled: true })
    expect(patch).toHaveBeenNthCalledWith(3, '/projects/koda/secrets/s1', { ...clashing, deliveries: ['JOB_VARIABLE'] })
    expect(patch).toHaveBeenNthCalledWith(4, '/projects/koda/secrets/s1', { ...clashing, repoId: 'r2' })
  })

  test('rotate patches the value beside the proof and replaces the row without keeping the value', async () => {
    const rotated = row({ version: 2 })
    const patch = jest.fn(async () => rotated)
    withApi({ get: jest.fn(async () => pageOf([row(), row({ id: 's2' })])), patch })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'global' })
    await store.load()

    const result = await store.rotate('s1', SENTINEL, proof)

    expect(patch).toHaveBeenCalledWith('/fleet/secrets/s1', { value: SENTINEL, ...proof })
    expect(result).toEqual(rotated)
    expect(store.secrets.value).toEqual([rotated, row({ id: 's2' })])
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
    expect(JSON.stringify(store.secrets.value)).not.toContain(SENTINEL)
  })

  test('setDisabled and setDeliveries patch their one field and replace the row', async () => {
    const disabled = row({ disabled: true })
    const undelivered = row({ deliveries: [] })
    const patch = jest.fn<() => Promise<unknown>>().mockResolvedValueOnce(disabled).mockResolvedValueOnce(undelivered)
    withApi({ get: jest.fn(async () => pageOf([row()])), patch })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'global' })
    await store.load()

    expect(await store.setDisabled('s1', true, proof)).toEqual(disabled)
    expect(store.secrets.value).toEqual([disabled])
    expect(await store.setDeliveries('s1', [], proof)).toEqual(undelivered)
    expect(store.secrets.value).toEqual([undelivered])

    expect(patch).toHaveBeenNthCalledWith(1, '/fleet/secrets/s1', { disabled: true, ...proof })
    expect(patch).toHaveBeenNthCalledWith(2, '/fleet/secrets/s1', { deliveries: [], ...proof })
  })

  test('moveToRepo sends a repo id, or null to move back to the project', async () => {
    const moved = row({ scope: 'REPO', repoId: 'r1' })
    const back = row({ scope: 'PROJECT' })
    const patch = jest.fn<() => Promise<unknown>>().mockResolvedValueOnce(moved).mockResolvedValueOnce(back)
    withApi({ get: jest.fn(async () => pageOf([row({ scope: 'PROJECT' })])), patch })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'project', slug: 'koda' })
    await store.load()

    await store.moveToRepo('s1', 'r1', proof)
    expect(store.secrets.value).toEqual([moved])
    await store.moveToRepo('s1', null, proof)
    expect(store.secrets.value).toEqual([back])

    expect(patch).toHaveBeenNthCalledWith(1, '/projects/koda/secrets/s1', { repoId: 'r1', ...proof })
    expect(patch).toHaveBeenNthCalledWith(2, '/projects/koda/secrets/s1', { repoId: null, ...proof })
  })

  test('moveToRepo on the global scope throws before any request', async () => {
    const patch = jest.fn()
    withApi({ patch })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'global' })

    await expect(store.moveToRepo('s1', 'r1', proof)).rejects.toThrow(Error)
    expect(patch).not.toHaveBeenCalled()
  })

  test('remove sends the proof as the DELETE body and drops the row', async () => {
    const del = jest.fn(async () => ({ deleted: true }))
    withApi({ get: jest.fn(async () => pageOf([row(), row({ id: 's2' })])), delete: del })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'global' })
    await store.load()

    await store.remove('s1', proof)

    expect(del).toHaveBeenCalledWith('/fleet/secrets/s1', { body: proof })
    expect(store.secrets.value).toEqual([row({ id: 's2' })])
  })

  test('a refused write rethrows the error untouched and leaves the rows alone', async () => {
    const failure = new Error('proof refused')
    const refuse = jest.fn(async () => { throw failure })
    withApi({ get: jest.fn(async () => pageOf([row()])), post: refuse, patch: refuse, delete: refuse })
    const { useSecrets } = await import(composablePath)
    const store = useSecrets({ kind: 'project', slug: 'koda' })
    await store.load()

    await expect(store.create({ name: 'N', level: 'LOW', value: SENTINEL, deliveries: [] }, proof)).rejects.toBe(failure)
    await expect(store.rotate('s1', SENTINEL, proof)).rejects.toBe(failure)
    await expect(store.setDisabled('s1', true, proof)).rejects.toBe(failure)
    await expect(store.setDeliveries('s1', [], proof)).rejects.toBe(failure)
    await expect(store.moveToRepo('s1', null, proof)).rejects.toBe(failure)
    await expect(store.remove('s1', proof)).rejects.toBe(failure)

    expect(store.secrets.value).toEqual([row()])
  })
})

describe('useSecretStores', () => {
  beforeEach(() => { (globalThis as Record<string, unknown>).useApi = undefined })

  const status = {
    stores: [{ id: 'main', kind: 'openbao', reachable: true, locked: false }],
    bindings: [{ level: 'LOW', storeId: 'main', offBoundStore: 0 }],
  }

  test('load reads the store status and keeps the answer', async () => {
    const get = jest.fn(async () => status)
    withApi({ get })
    const { useSecretStores } = await import(composablePath)
    const stores = useSecretStores()

    expect(stores.status.value).toBeNull()
    await stores.load()

    expect(get).toHaveBeenCalledWith('/fleet/secret-stores')
    expect(stores.status.value).toEqual(status)
    expect(stores.pending.value).toBe(false)
  })

  test('a failed read rethrows untouched and keeps the last answer', async () => {
    const failure = new Error('unavailable')
    const get = jest.fn<() => Promise<unknown>>().mockResolvedValueOnce(status).mockRejectedValueOnce(failure)
    withApi({ get })
    const { useSecretStores } = await import(composablePath)
    const stores = useSecretStores()
    await stores.load()

    await expect(stores.load()).rejects.toBe(failure)

    expect(stores.status.value).toEqual(status)
    expect(stores.pending.value).toBe(false)
  })
})
