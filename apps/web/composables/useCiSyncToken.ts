/**
 * The GitLab CI sync token of one of a project's repos. Saving and removing carry a fresh proof of identity
 * in their body. Errors are rethrown untouched, because the screens decide what each status means.
 */
import { ref } from 'vue'
import type { IdentityProof } from '~/composables/useSecrets'
import { apiPath } from '~/lib/api-path'
import type { CiSyncTokenStatus } from '~/lib/ci-sync-token'

export function useCiSyncToken(slug: () => string, repoId: () => string) {
  const { $api } = useApi()
  const path = (): string => apiPath`/projects/${slug()}/fleet/repos/${repoId()}/ci-token`
  /** Null until the first answer. */
  const status = ref<CiSyncTokenStatus | null>(null)

  /** An answer about a repo that is no longer the one asked about is dropped. */
  async function answer(at: string, request: Promise<CiSyncTokenStatus>): Promise<void> {
    const next = await request
    if (at === path()) status.value = next
  }

  async function load(): Promise<void> {
    const at = path()
    await answer(at, $api.get<CiSyncTokenStatus>(at))
  }

  async function save(token: string, proof: IdentityProof): Promise<void> {
    const at = path()
    await answer(at, $api.put<CiSyncTokenStatus>(at, { ...proof, token }))
  }

  async function remove(proof: IdentityProof): Promise<void> {
    const at = path()
    await answer(at, $api.delete(at, { body: { ...proof } })
      .then(() => ({ configured: false, username: null, expiresAt: null, invalid: false, savedAt: null })))
  }

  return { status, load, save, remove }
}
