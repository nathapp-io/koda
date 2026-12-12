import { afterEach, describe, expect, jest, test } from '@jest/globals'
import type { ModelProviders } from '~/lib/model-providers'

const g = globalThis as Record<string, unknown>
const ANSWER: ModelProviders = { providers: [{ providerId: 'openai', runnerLogin: true, kodaKey: false }], vaultRunners: 1, modelAvailable: true }

async function load(get: jest.Mock, slug: () => string = () => 'acme') {
  g.useApi = () => ({ $api: { get } })
  return (await import('~/composables/useModelProviders')).useModelProviders(slug)
}

describe('useModelProviders', () => {
  afterEach(() => { delete g.useApi; delete g.useAppToast })

  test('AC-4: reads the current project route on load', async () => {
    const get = jest.fn(async () => ANSWER)
    const providers = await load(get)
    await providers.load()
    expect(get).toHaveBeenCalledWith('/projects/acme/fleet/model-providers')
  })

  test('AC-5: stores the answer after load', async () => {
    const providers = await load(jest.fn(async () => ANSWER))
    await providers.load()
    expect(providers.data.value).toEqual(ANSWER)
  })

  test('AC-6 and AC-7: marks rejection failed and leaves data null', async () => {
    const providers = await load(jest.fn(async () => { throw new Error('offline') }))
    await providers.load()
    expect(providers.failed.value).toBe(true)
    expect(providers.data.value).toBeNull()
  })

  test('clears a successful answer on failed reload and recovers on the next success', async () => {
    const toast = jest.fn()
    g.useAppToast = () => ({ error: toast })
    const get = jest.fn<() => Promise<ModelProviders>>()
      .mockResolvedValueOnce(ANSWER)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(ANSWER)
    const providers = await load(get)

    await providers.load()
    expect(providers.data.value).toEqual(ANSWER)
    expect(providers.failed.value).toBe(false)

    await providers.load()
    expect(providers.failed.value).toBe(true)
    expect(providers.data.value).toBeNull()
    expect(toast).not.toHaveBeenCalled()

    await providers.load()
    expect(providers.failed.value).toBe(false)
    expect(providers.data.value).toEqual(ANSWER)
  })

  test('AC-8: does not toast when the read rejects', async () => {
    const toast = jest.fn()
    g.useAppToast = () => ({ error: toast })
    const providers = await load(jest.fn(async () => { throw new Error('offline') }))
    await providers.load()
    expect(toast).not.toHaveBeenCalled()
  })

  test('uses the latest slug getter value for each load', async () => {
    let slug = 'first'
    const get = jest.fn(async () => ANSWER)
    const providers = await load(get, () => slug)
    slug = 'second'
    await providers.load()
    expect(get).toHaveBeenCalledWith('/projects/second/fleet/model-providers')
  })
})
