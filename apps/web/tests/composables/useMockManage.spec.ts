import { describe, expect, jest, test } from '@jest/globals'
import { enI18n } from '../helpers/fleet-harness'
import { nextTick } from 'vue'
import { loadSourceModule, webFile } from '../helpers/mount-sfc'
import type { MockManage } from '~/composables/useMockManage'
import { projectMockApi, type MockApi } from '~/lib/mock-api'

const file = webFile('composables', 'useMockManage.ts')
const PATH = '/projects/acme/mocks/m1'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}

function setup() {
  const patch = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const post = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const put = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const remove = jest.fn(async (_path: string): Promise<unknown> => undefined)
  const reload = jest.fn(async (): Promise<void> => undefined)
  const module = loadSourceModule(file, { useI18n: enI18n, useApi: () => ({ $api: { patch, post, put, delete: remove } }) })
  const make = module.useMockManage as (api: MockApi, mockId: string, reload: () => unknown) => MockManage
  return { manage: make(projectMockApi('acme', 'th1'), 'm1', reload), patch, post, put, remove, reload }
}

describe('useMockManage', () => {
  test('renames and reloads', async () => {
    const { manage, patch, reload } = setup()
    await expect(manage.rename('New name')).resolves.toBe(true)
    expect(patch).toHaveBeenCalledWith(PATH, { title: 'New name' })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test.each([['archive'], ['restore']] as const)('%s posts to its route and reloads', async (action) => {
    const { manage, post, reload } = setup()
    await expect(manage[action]()).resolves.toBe(true)
    expect(post).toHaveBeenCalledWith(`${PATH}/${action}`, {})
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test.each([[['r2', 'r1']], [[]]])('sets the target repositories %j and reloads', async (repoIds) => {
    const { manage, put, reload } = setup()
    await expect(manage.setTargets(repoIds)).resolves.toBe(true)
    expect(put).toHaveBeenCalledWith(`${PATH}/targets`, { repoIds })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test('deletes without reading the mock that is gone', async () => {
    const { manage, remove, reload } = setup()
    await expect(manage.remove()).resolves.toBe(true)
    expect(remove).toHaveBeenCalledWith(PATH)
    expect(reload).not.toHaveBeenCalled()
  })

  test('shows a refusal\'s message after reading the mock again, and clears it on the next try', async () => {
    const { manage, remove, reload } = setup()
    remove.mockRejectedValueOnce(new Error('Mock not found'))
    await expect(manage.remove()).resolves.toBe(false)
    expect(manage.error.value).toBe('Mock not found')
    expect(reload).toHaveBeenCalledTimes(1)
    expect(manage.busy.value).toBe(false)
    await manage.remove()
    expect(manage.error.value).toBeNull()
  })

  test('runs one change at a time, busy until the mock has been read again', async () => {
    const { manage, post, remove, reload } = setup()
    let release: () => void = () => undefined
    reload.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    const first = manage.archive()
    await flush()
    expect(manage.busy.value).toBe(true)
    await expect(manage.restore()).resolves.toBe(false)
    await expect(manage.remove()).resolves.toBe(false)
    release()
    await first
    expect(post).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
    expect(manage.busy.value).toBe(false)
  })
})
