import { computed, ref } from 'vue'
import { apiPath } from '~/lib/api-path'

/** What `GET /projects/:slug` answers, narrowed to what a caller resolving a route needs. */
interface ProjectRefAnswer {
  id?: string
  name?: unknown
}

/** One project's resolved answer, tagged with the slug it was read for. */
interface ResolvedProject {
  slug: string
  id: string | null
  name: string | null
}

/**
 * P3b US-001: a route's project slug resolved to its API id.
 *
 * The engine's list filters on `projectId`, while every project page routes on the slug, so a
 * project-scoped surface (the project inbox, the budget banner) needs this one lookup first.
 *
 * `load` throws: a failed `GET /projects/:slug` is the caller's to present (`web.md`: surface every
 * refusal with `extractApiError`), and the failure handling differs per surface — the inbox lists
 * nothing and toasts, the banner stays silent.
 *
 * The answer belongs to the slug it was read for. A wizard step can outlive the project it shows
 * (`?project=` is URL state), so `id` and `name` read null the moment the slug moves on — a new
 * project, or no project at all — until that slug's own read answers. Otherwise a panel that needs
 * the project id would act on the previous project, and the header would name a project the page
 * no longer shows.
 */
export function useProjectRef(slug: string | (() => string)) {
  const { $api } = useApi()
  const resolved = ref<ResolvedProject | null>(null)
  let latestRequest = 0

  const slugAt = (): string => (typeof slug === 'function' ? slug() : slug)
  const forCurrentSlug = (): ResolvedProject | null => (resolved.value?.slug === slugAt() ? resolved.value : null)
  const id = computed(() => forCurrentSlug()?.id ?? null)
  const name = computed(() => forCurrentSlug()?.name ?? null)

  async function load(): Promise<string | null> {
    const request = ++latestRequest
    const requestedSlug = slugAt()
    const project = await $api.get<ProjectRefAnswer | null>(apiPath`/projects/${requestedSlug}`)
    // A late answer for a project the caller already left is dropped — both when a newer load
    // overtook this one and when the slug changed while this request was in flight.
    if (request !== latestRequest || slugAt() !== requestedSlug) return id.value
    resolved.value = {
      slug: requestedSlug,
      id: project?.id ?? null,
      name: typeof project?.name === 'string' && project.name.length > 0 ? project.name : null,
    }
    return id.value
  }

  return { id, name, load }
}
