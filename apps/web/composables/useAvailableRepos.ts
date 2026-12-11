import { ref } from 'vue'
import type { Ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import type { FleetAvailableRepos } from '~/lib/fleet-types'

/** The route US-002 exposes the listing on. */
export const AVAILABLE_REPOS_PATH = '/fleet/repos/available'

export interface AvailableReposOptions {
  /** Ignore the API's cache and read the forge again (the answer still replaces the cache). */
  refresh?: boolean
}

export interface AvailableReposHandle {
  /** Read the listing; never throws — a failure lands in `error`. */
  load: (opts?: AvailableReposOptions) => Promise<void>
  /** The last accepted listing, null before the first answer and after a failed or unusable one. */
  listing: Ref<FleetAvailableRepos | null>
  /** Why the listing is unusable (the API's message, or the marker below); null while it is fine. */
  error: Ref<string | null>
  /** A request is in flight. */
  pending: Ref<boolean>
}

/**
 * The body a 2xx answer must carry. It is a marker rather than copy: the dialog words the failure
 * itself, through `fleet.repos.picker.unavailable`.
 */
export const INVALID_LISTING = 'invalid_listing'

/**
 * US-003: the reachable-repo listing the add-repo dialog's picker shows.
 *
 * The listing is the API's (US-002 already marks every registered identity and caches the forge
 * read), so this composable adds only what a form needs: three states and the ordering rule that
 * makes a Refresh safe. `load` never rejects — the caller renders `error` instead — and every answer
 * is checked against the number of the request that is current, so an older request's late answer
 * cannot overwrite a newer one (a second Refresh, or a reload after the dialog reopened).
 */
export function useAvailableRepos(): AvailableReposHandle {
  const { $api } = useApi()
  const listing = ref<FleetAvailableRepos | null>(null)
  const error = ref<string | null>(null)
  const pending = ref(false)
  /** The number of the newest request; an answer to any other one is stale. */
  let current = 0

  async function load(opts: AvailableReposOptions = {}): Promise<void> {
    const request = (current += 1)
    pending.value = true
    // A retry starts clean, so a stale "unavailable" note cannot sit next to a listing that is
    // being fetched again.
    error.value = null
    try {
      const answer = await $api.get<FleetAvailableRepos>(AVAILABLE_REPOS_PATH, {
        query: opts.refresh === true
          ? { provider: 'github', refresh: 'true' }
          : { provider: 'github' },
      })
      if (request !== current) return
      if (answer === null || answer === undefined || !Array.isArray(answer.accounts)) {
        listing.value = null
        error.value = INVALID_LISTING
        return
      }
      listing.value = answer
    }
    catch (err: unknown) {
      if (request !== current) return
      listing.value = null
      error.value = extractApiError(err)
    }
    finally {
      if (request === current) pending.value = false
    }
  }

  return { load, listing, error, pending }
}
