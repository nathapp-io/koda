import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'

/** Project-level Dispatch defaults, loaded without surfacing a toast on the Dispatch page. */
export function useProjectDispatchDefaults(slug: string) {
  const { $api } = useApi()
  const recommendedProfiles = ref<string[]>([])

  async function load(): Promise<void> {
    recommendedProfiles.value = []
    try {
      const project = await $api.get<{ recommendedProfiles?: unknown }>(apiPath`/projects/${slug}`)
      if (Array.isArray(project.recommendedProfiles) && project.recommendedProfiles.every((name): name is string => typeof name === 'string')) {
        recommendedProfiles.value = project.recommendedProfiles
      }
    }
    catch {
      // Dispatch defaults are optional; an unavailable project read must not block the form.
    }
  }

  return { recommendedProfiles, load }
}
