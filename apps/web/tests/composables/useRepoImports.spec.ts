import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { loadSourceModule, mountSetup, webFile } from '../helpers/mount-sfc'

type ImportRecord = {
  id: string
  fleetRepoId: string
  syncMode: 'off' | 'polling'
  pollingIntervalMs: number
  allowedAuthors: string[]
  lastSyncedAt: string | null
  lastSync: null
}
const record: ImportRecord = {
  id: 'import-id', fleetRepoId: 'repo-id', syncMode: 'off', pollingIntervalMs: 60000,
  allowedAuthors: [], lastSyncedAt: null, lastSync: null,
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
function composable(api: Record<string, jest.Mock>) {
  return (loadSourceModule(webFile('composables', 'useRepoImports.ts'), {
    useApi: () => ({ $api: api }),
  }) as { useRepoImports: (slug: () => string) => {
    imports: Vue.Ref<Record<string, ImportRecord>>
    load: () => Promise<void>
    create: (repoId: string, body: { syncMode: 'off' | 'polling' }) => Promise<unknown>
    update: (repoId: string, body: { syncMode: 'off' | 'polling' }) => Promise<unknown>
  } }).useRepoImports
}

describe('useRepoImports', () => {
  test('AC-1: load reads the project repo imports endpoint', async () => {
    const get = jest.fn().mockResolvedValue([])
    const useRepoImports = composable({ get })
    const mounted = mountSetup(() => useRepoImports(() => 'demo').load())
    await Promise.resolve()
    await Promise.resolve()
    expect(get).toHaveBeenCalledWith('/projects/demo/vcs/repo-imports')
    mounted.unmount()
  })

  test('AC-10: a pending create result is returned but never stored', async () => {
    const pending = { id: 'approval', permissionKey: 'vcs.connection.create', status: 'pending' }
    const post = jest.fn().mockResolvedValue(pending)
    const useRepoImports = composable({ get: jest.fn().mockResolvedValue([]), post })
    let imports!: Vue.Ref<Record<string, ImportRecord>>
    let create!: (repoId: string, body: { syncMode: 'off' | 'polling' }) => Promise<unknown>
    const mounted = mountSetup(() => { const api = useRepoImports(() => 'demo'); imports = api.imports; create = api.create })
    const result = await create('repo-id', { syncMode: 'polling' })
    expect(result).toEqual(pending)
    expect(imports.value).toEqual({})
    mounted.unmount()
  })

  test('AC-15: a pending update result is returned but never stored', async () => {
    const pending = { id: 'approval', permissionKey: 'vcs.connection.update', status: 'pending' }
    const patch = jest.fn().mockResolvedValue(pending)
    const get = jest.fn().mockResolvedValue([record])
    const useRepoImports = composable({ get, patch })
    let imports!: Vue.Ref<Record<string, ImportRecord>>
    let load!: () => Promise<void>
    let update!: (repoId: string, body: { syncMode: 'off' | 'polling' }) => Promise<unknown>
    const mounted = mountSetup(() => { const api = useRepoImports(() => 'demo'); imports = api.imports; load = api.load; update = api.update })
    await load()
    const before = { ...imports.value }
    const result = await update('repo-id', { syncMode: 'polling' })
    expect(result).toEqual(pending)
    expect(imports.value).toEqual(before)
    mounted.unmount()
  })

  test('stale create completion after project navigation does not modify the new project imports', async () => {
    const response = deferred<ImportRecord>()
    const post = jest.fn().mockReturnValue(response.promise)
    const slug = Vue.ref('first')
    const useRepoImports = composable({ get: jest.fn().mockResolvedValue([]), post })
    let imports!: Vue.Ref<Record<string, ImportRecord>>
    let create!: (repoId: string, body: { syncMode: 'off' | 'polling' }) => Promise<unknown>
    const mounted = mountSetup(() => { const api = useRepoImports(() => slug.value); imports = api.imports; create = api.create })
    const createPromise = create('same-repo-id', { syncMode: 'polling' })
    slug.value = 'second'
    response.resolve({ ...record, fleetRepoId: 'same-repo-id' })
    await createPromise
    expect(imports.value).toEqual({})
    mounted.unmount()
  })

  test('stale update completion after project navigation does not modify the new project imports', async () => {
    const response = deferred<ImportRecord>()
    const patch = jest.fn().mockReturnValue(response.promise)
    const slug = Vue.ref('first')
    const useRepoImports = composable({ get: jest.fn().mockResolvedValue([record]), patch })
    let imports!: Vue.Ref<Record<string, ImportRecord>>
    let load!: () => Promise<void>
    let update!: (repoId: string, body: { syncMode: 'off' | 'polling' }) => Promise<unknown>
    const mounted = mountSetup(() => { const api = useRepoImports(() => slug.value); imports = api.imports; load = api.load; update = api.update })
    await load()
    const updatePromise = update('repo-id', { syncMode: 'polling' })
    slug.value = 'second'
    response.resolve({ ...record, syncMode: 'polling' })
    await updatePromise
    expect(imports.value).toEqual({})
    mounted.unmount()
  })
})
