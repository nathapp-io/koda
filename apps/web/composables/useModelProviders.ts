import { ref } from 'vue'
import type { Ref } from 'vue'
import { modelProvidersPath } from '~/lib/model-providers'
import type { ModelProviders } from '~/lib/model-providers'

export function useModelProviders(slug: () => string): {
  data: Ref<ModelProviders | null>
  failed: Ref<boolean>
  load(): Promise<void>
} {
  const { $api } = useApi()
  const data = ref<ModelProviders | null>(null)
  const failed = ref(false)

  async function load(): Promise<void> {
    try {
      data.value = await $api.get<ModelProviders>(modelProvidersPath(slug()))
      failed.value = false
    }
    catch {
      // Discovery is optional: discard stale choices and vault warnings on every failed read.
      data.value = null
      failed.value = true
    }
  }

  return { data, failed, load }
}
