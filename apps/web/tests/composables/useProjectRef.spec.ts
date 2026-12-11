import { afterEach, describe, expect, jest, test } from '@jest/globals'

type Fn = (...args: unknown[]) => Promise<unknown>
function install(api: { get?: Fn }) {
  (globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
}
afterEach(() => { delete (globalThis as Record<string, unknown>).useApi })

async function fresh() {
  jest.resetModules()
  return import('~/composables/useProjectRef')
}

// ─────────────────────────────────────────────────────────────────────────────
// US-001 AC-14 — a slug resolved to its id
// ─────────────────────────────────────────────────────────────────────────────

describe('US-001 AC-14: useProjectRef', () => {
  test('AC-14: load resolves GET /projects/sandbox into the id', async () => {
    const get = jest.fn(async () => ({ id: 'p1' }))
    install({ get })
    const { useProjectRef } = await fresh()
    const project = useProjectRef('sandbox')

    expect(project.id.value).toBeNull()
    await project.load()

    expect(get).toHaveBeenCalledWith('/projects/sandbox')
    expect(project.id.value).toBe('p1')
  })

  test('AC-14 (edge): the slug is escaped into one path segment', async () => {
    const get = jest.fn(async () => ({ id: 'p1' }))
    install({ get })
    const { useProjectRef } = await fresh()

    await useProjectRef('a b').load()

    expect(get).toHaveBeenCalledWith('/projects/a%20b')
  })

  test('AC-14 (edge): load returns the id, and answers null for a project without one', async () => {
    const found = jest.fn(async () => ({ id: 'p1' }))
    install({ get: found })
    const { useProjectRef } = await fresh()
    expect(await useProjectRef('sandbox').load()).toBe('p1')

    const missing = jest.fn(async () => ({}))
    install({ get: missing })
    const fresh2 = await fresh()
    expect(await fresh2.useProjectRef('sandbox').load()).toBeNull()
  })

  test('AC-11: load sets the project name when the answer provides one', async () => {
    install({ get: jest.fn(async () => ({ id: 'p1', name: 'Pulse' })) })
    const { useProjectRef } = await fresh()
    const project = useProjectRef('pulse')
    await project.load()
    expect(project.name.value).toBe('Pulse')
  })

  test('AC-12: load leaves name null when the answer has no name', async () => {
    install({ get: jest.fn(async () => ({ id: 'p1' })) })
    const { useProjectRef } = await fresh()
    const project = useProjectRef('pulse')
    await project.load()
    expect(project.name.value).toBeNull()
  })

  test('AC-13: resolves a getter slug when load is called', async () => {
    const get = jest.fn(async () => ({ id: 'p1', name: 'Bee' }))
    install({ get })
    const { useProjectRef } = await fresh()
    let current = 'a'
    const project = useProjectRef(() => current)
    current = 'b'
    await project.load()
    expect(get).toHaveBeenCalledWith('/projects/b')
  })

  test('AC-14: load resolves the id while also reading the name', async () => {
    install({ get: jest.fn(async () => ({ id: 'p1', name: 'Pulse' })) })
    const { useProjectRef } = await fresh()
    expect(await useProjectRef('pulse').load()).toBe('p1')
  })

  test('a slug change clears the previous project id and name before any new read answers', async () => {
    install({ get: jest.fn(async () => ({ id: 'p1', name: 'Pulse' })) })
    const { useProjectRef } = await fresh()
    const { ref } = await import('vue')
    const current = ref('pulse')
    const project = useProjectRef(() => current.value)
    await project.load()
    expect(project.id.value).toBe('p1')
    expect(project.name.value).toBe('Pulse')

    current.value = 'ops'
    expect(project.id.value).toBeNull()
    expect(project.name.value).toBeNull()
  })

  test('clearing the project clears the resolved id and name', async () => {
    const get = jest.fn(async () => ({ id: 'p1', name: 'Pulse' }))
    install({ get })
    const { useProjectRef } = await fresh()
    const { ref } = await import('vue')
    const current = ref('pulse')
    const project = useProjectRef(() => current.value)
    await project.load()

    current.value = ''
    expect(project.id.value).toBeNull()
    expect(project.name.value).toBeNull()
    expect(get).toHaveBeenCalledTimes(1)
  })

  test('a late answer for the previous slug does not become the current project name', async () => {
    const pending: Array<(value: unknown) => void> = []
    install({ get: jest.fn(() => new Promise((resolve) => { pending.push(resolve) })) })
    const { useProjectRef } = await fresh()
    const { ref } = await import('vue')
    const current = ref('pulse')
    const project = useProjectRef(() => current.value)

    const first = project.load()
    current.value = 'ops'
    const second = project.load()
    pending[0]?.({ id: 'p1', name: 'Pulse' })
    await first
    expect(project.name.value).toBeNull()
    expect(project.id.value).toBeNull()

    pending[1]?.({ id: 'p2', name: 'Ops' })
    await second
    expect(project.id.value).toBe('p2')
    expect(project.name.value).toBe('Ops')
  })

  test('a cleared slug rejects the in-flight answer instead of resurrecting it', async () => {
    const pending: Array<(value: unknown) => void> = []
    install({ get: jest.fn(() => new Promise((resolve) => { pending.push(resolve) })) })
    const { useProjectRef } = await fresh()
    const { ref } = await import('vue')
    const current = ref('pulse')
    const project = useProjectRef(() => current.value)

    const load = project.load()
    current.value = ''
    pending[0]?.({ id: 'p1', name: 'Pulse' })
    await load
    expect(project.id.value).toBeNull()
    expect(project.name.value).toBeNull()
  })

  test('AC-14 (edge): a failed load throws so the caller presents it, and keeps no id', async () => {
    install({ get: jest.fn(async () => { throw new Error('404') }) })
    const { useProjectRef } = await fresh()
    const project = useProjectRef('sandbox')

    await expect(project.load()).rejects.toThrow('404')
    expect(project.id.value).toBeNull()
  })
})
