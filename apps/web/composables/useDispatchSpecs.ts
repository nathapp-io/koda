import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import type { SpecFileEntry, SpecFileList } from '~/lib/fleet-types'

export type DispatchSpecsStatus = 'idle' | 'loading' | 'ready' | 'failed'

/** Loads spec paths for a repository/ref without surfacing picker failures as toasts. */
export function useDispatchSpecs(slug: string) {
  const { $api } = useApi()
  const files = ref<SpecFileEntry[]>([])
  const truncated = ref(false)
  const status = ref<DispatchSpecsStatus>('idle')
  let sequence = 0

  async function load(repoId: string, refName: string): Promise<void> {
    const request = ++sequence
    files.value = []
    truncated.value = false
    status.value = 'loading'

    const trimmedRef = refName.trim()
    const path = apiPath`/projects/${slug}/fleet/repos/${repoId}/specs`
    try {
      const result = await $api.get<SpecFileList>(
        path,
        ...(trimmedRef ? [{ query: { ref: trimmedRef } }] : []),
      )
      if (request !== sequence) return
      files.value = result.files
      truncated.value = result.truncated
      status.value = 'ready'
    }
    catch {
      if (request !== sequence) return
      files.value = []
      truncated.value = false
      status.value = 'failed'
    }
  }

  function reset(): void {
    sequence++
    status.value = 'idle'
    files.value = []
    truncated.value = false
  }

  return { files, truncated, status, load, reset }
}
