import * as z from 'zod'
import { boundedArray } from '~/lib/bounded-array'
import { MAX_PROFILES, PROFILE_NAME_RE, RESERVED_PROFILE_PREFIX } from '~/lib/fleet-dispatch'
import type { TranslateNamed } from '~/lib/fleet-budgets'

/**
 * The project's recommended profile chain (dispatch-form US-015). Mirrors `UpdateProjectDto.recommendedProfiles`
 * (apps/api/src/projects/dto/update-project.dto.ts): at most eight names, each a profile name that is not a
 * reserved `koda-job-` one, with no duplicates. The server stays the authority; this only stops a save that the
 * API would refuse with a bare toast, and its messages are the dispatch form's own profile-chain keys.
 */
export function buildRecommendedProfilesSchema(t: TranslateNamed) {
  return z.object({
    recommendedProfiles: boundedArray(z.string(), MAX_PROFILES, t('fleet.dispatch.validation.profilesMax'))
      .refine(list => list.every(p => PROFILE_NAME_RE.test(p) && !p.startsWith(RESERVED_PROFILE_PREFIX)), t('fleet.dispatch.validation.profileName'))
      .refine(list => new Set(list).size === list.length, t('fleet.dispatch.validation.profileDuplicate')),
  })
}

export type RecommendedProfilesFormValues = z.infer<ReturnType<typeof buildRecommendedProfilesSchema>>

/**
 * What a chain *is* for comparison: the same names in the same order. The settings card compares the chain it
 * synced from with the one the project prop carries, so an unrelated refresh (another settings card saved, the
 * thread-PR toggle) leaves the person's edits alone.
 */
export const chainKey = (chain: readonly string[] | undefined): string => JSON.stringify(chain ?? [])
