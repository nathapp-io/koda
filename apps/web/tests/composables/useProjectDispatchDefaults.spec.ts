import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { loadSourceModule, webFile } from '../helpers/mount-sfc'

describe('useProjectDispatchDefaults', () => {
  test('AC-1: loads recommended profiles for the project', async () => {
    const calls: string[] = []
    const module = loadSourceModule(webFile('composables', 'useProjectDispatchDefaults.ts'), {
      ref: Vue.ref,
      useApi: () => ({ $api: { get: async (path: string) => { calls.push(path); return { recommendedProfiles: ['native'] } } } }),
    })
    const defaults = (module.useProjectDispatchDefaults as (slug: string) => { recommendedProfiles: { value: string[] }; load: () => Promise<void> })('web')
    await defaults.load()
    expect(calls).toEqual(['/projects/web'])
    expect(defaults.recommendedProfiles.value).toEqual(['native'])
  })

  test('AC-2: a rejected read resolves and keeps recommendations empty', async () => {
    const module = loadSourceModule(webFile('composables', 'useProjectDispatchDefaults.ts'), {
      ref: Vue.ref,
      useApi: () => ({ $api: { get: async () => { throw new Error('offline') } } }),
    })
    const defaults = (module.useProjectDispatchDefaults as (slug: string) => { recommendedProfiles: { value: string[] }; load: () => Promise<void> })('web')
    await expect(defaults.load()).resolves.toBeUndefined()
    expect(defaults.recommendedProfiles.value).toEqual([])
  })
})
