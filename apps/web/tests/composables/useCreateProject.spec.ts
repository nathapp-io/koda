import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { join } from 'path'

const composablePath = join(__dirname, '../..', 'composables', 'useCreateProject.ts')

type Post = (...args: unknown[]) => Promise<unknown>
function install(post: Post) {
  (globalThis as Record<string, unknown>).useApi = () => ({ $api: { post } })
}
afterEach(() => { delete (globalThis as Record<string, unknown>).useApi })

async function fresh() {
  jest.resetModules()
  return import(composablePath)
}

describe('US-002 useCreateProject', () => {
  test('AC-5: trims name and drops blank optional description', async () => {
    const post = jest.fn(async () => ({ id: 'p1', slug: 'pulse', name: 'Pulse' }))
    install(post)
    const { useCreateProject } = await fresh()
    await useCreateProject().create({ name: ' Pulse ', slug: 'pulse', key: 'PULS', description: '  ' })
    expect(post).toHaveBeenCalledWith('/projects', { name: 'Pulse', slug: 'pulse', key: 'PULS' })
  })

  test("AC-6: sends non-empty description", async () => {
    const post = jest.fn(async () => ({ id: 'p1', slug: 'pulse', name: 'Pulse' }))
    install(post)
    const { useCreateProject } = await fresh()
    await useCreateProject().create({ name: 'Pulse', slug: 'pulse', key: 'PULS', description: 'Alerts' })
    expect(post).toHaveBeenCalledWith('/projects', { name: 'Pulse', slug: 'pulse', key: 'PULS', description: 'Alerts' })
  })

  test('AC-7: returns a created project with only its public summary', async () => {
    install(jest.fn(async () => ({ id: 'p1', slug: 'pulse', name: 'Pulse', key: 'PULS' })))
    const { useCreateProject } = await fresh()
    await expect(useCreateProject().create({ name: 'Pulse', slug: 'pulse', key: 'PULS' })).resolves.toEqual({ kind: 'created', project: { id: 'p1', slug: 'pulse', name: 'Pulse' } })
  })

  test('AC-8: returns matching pending approval request', async () => {
    const request = { id: 'apr-1', permissionKey: 'project.create', status: 'pending' }
    install(jest.fn(async () => request))
    const { useCreateProject } = await fresh()
    await expect(useCreateProject().create({ name: 'Pulse', slug: 'pulse', key: 'PULS' })).resolves.toEqual({ kind: 'pending', request })
  })

  test('AC-9: propagates the original request error', async () => {
    const error = new Error('offline')
    install(jest.fn(async () => { throw error }))
    const { useCreateProject } = await fresh()
    await expect(useCreateProject().create({ name: 'Pulse', slug: 'pulse', key: 'PULS' })).rejects.toBe(error)
  })

  test('AC-10: rejects an unexpected 2xx answer', async () => {
    install(jest.fn(async () => ({ ok: true })))
    const { useCreateProject } = await fresh()
    await expect(useCreateProject().create({ name: 'Pulse', slug: 'pulse', key: 'PULS' })).rejects.toThrow('Unexpected answer to POST /projects')
  })
})
