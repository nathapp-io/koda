import { ref } from 'vue'
import { useApi } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'

/**
 * Whether this koda has chat threads switched on. The API says so on the thread list and nowhere else, so this
 * asks for one row of it, once, and only when `ask` is called. Null until it answered, and after a failure: a
 * page offers nothing it is not sure of.
 */
export function useThreadsEnabled(slug: string) {
  const { $api } = useApi()
  const enabled = ref<boolean | null>(null)
  let asked = false

  async function ask(): Promise<void> {
    if (asked) return
    asked = true
    try {
      const answer = await $api.get<{ threadsEnabled?: boolean }>(apiPath`/projects/${slug}/threads`, { query: { size: '1' } })
      enabled.value = answer?.threadsEnabled !== false
    } catch {
      // Asked again the next time the page needs it.
      asked = false
    }
  }

  return { enabled, ask }
}
