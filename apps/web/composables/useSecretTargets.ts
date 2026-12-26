/**
 * The CI targets of the secrets of one scope. Adding and removing carry a fresh proof of identity in their
 * body; a sync does not. Errors are rethrown untouched, because the screens decide what each status means.
 */
import { ref } from 'vue'
import { itemPath } from '~/composables/useSecrets'
import type { IdentityProof, SecretsScope } from '~/composables/useSecrets'
import type { CiTargetInput, CiTargetRow } from '~/lib/ci-targets'

export function useSecretTargets(scope: SecretsScope) {
  const { $api } = useApi()
  /** Null until the first answer. */
  const targets = ref<CiTargetRow[] | null>(null)
  let last: Promise<unknown> = Promise.resolve()

  const targetsPath = (secretId: string): string => `${itemPath(scope, secretId)}/targets`

  /** Reads run one after another, so an older answer never lands on a newer one. */
  function load(secretId: string): Promise<void> {
    const next = last.then(async () => {
      targets.value = await $api.get<CiTargetRow[]>(targetsPath(secretId))
    })
    last = next.catch(() => undefined)
    return next
  }

  async function add(secretId: string, input: CiTargetInput, proof: IdentityProof): Promise<void> {
    await $api.post(targetsPath(secretId), { ...proof, ...input })
  }

  async function remove(secretId: string, targetId: string, keepForgeCopy: boolean, proof: IdentityProof): Promise<void> {
    await $api.delete(`${targetsPath(secretId)}/${encodeURIComponent(targetId)}`, { body: { ...proof, keepForgeCopy } })
  }

  /** Writes every copy of the secret again. */
  async function sync(secretId: string): Promise<void> {
    await $api.post(`${itemPath(scope, secretId)}/sync`)
  }

  return { targets, load, add, remove, sync }
}
