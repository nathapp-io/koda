import { describe, expect, test } from '@jest/globals'
import { loadSourceModule, mountSetup, webFile } from '../helpers/mount-sfc'

describe('useRepoImports', () => {
  test('AC-1: load reads the project repo imports endpoint', async () => {
    const get = jest.fn().mockResolvedValue({ records: [] })
    const useRepoImports = (loadSourceModule(webFile('composables', 'useRepoImports.ts'), {
      useApi: () => ({ $api: { get } }),
    }) as { useRepoImports: (slug: () => string) => { load: () => Promise<void> } }).useRepoImports
    const mounted = mountSetup(() => useRepoImports(() => 'demo').load())
    await Promise.resolve()
    await Promise.resolve()
    expect(get).toHaveBeenCalledWith('/projects/demo/vcs/repo-imports')
    mounted.unmount()
  })
})
