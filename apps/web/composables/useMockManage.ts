/**
 * Renaming, aiming, archiving, restoring and deleting a mock. Nothing is changed locally: a change is followed by a fresh
 * read, except a delete, after which there is nothing left to read.
 */
import { ref, type Ref } from 'vue'
import { apiErrorText } from '~/composables/useApi'
import type { MockApi } from '~/lib/mock-api'

export interface MockManage {
  busy: Ref<boolean>
  /** The message of the last refusal. */
  error: Ref<string | null>
  /** Each resolves true when the change ran; false when it was refused or another one was under way. */
  rename: (title: string) => Promise<boolean>
  /** An empty list puts the mock back on the default. */
  setTargets: (repoIds: string[]) => Promise<boolean>
  archive: () => Promise<boolean>
  restore: () => Promise<boolean>
  remove: () => Promise<boolean>
}

/** `onTargetRefused` runs after a target the API would not take: the list it was chosen from is out of date. */
export function useMockManage(
  api: MockApi,
  mockId: string,
  reload: () => unknown,
  onTargetRefused: () => unknown = () => undefined,
): MockManage {
  const { $api } = useApi()
  const { t } = useI18n()
  const path = api.manage(mockId)
  const targets = api.targets(mockId)
  const busy = ref(false)
  const error = ref<string | null>(null)

  const change = async (
    call: () => Promise<unknown>,
    done: () => unknown = reload,
    refused: (refusal: unknown) => unknown = () => undefined,
  ): Promise<boolean> => {
    if (busy.value) return false
    busy.value = true
    error.value = null
    try {
      await call()
      await done()
      return true
    } catch (refusal) {
      // A refusal can mean the page is out of date: the mock was archived or deleted meanwhile.
      const message = apiErrorText(refusal, t)
      await refused(refusal)
      await reload()
      error.value = message
      return false
    } finally {
      busy.value = false
    }
  }

  return {
    busy,
    error,
    rename: title => change(() => $api.patch(path, { title })),
    setTargets: repoIds => targets === null
      ? Promise.resolve(false)
      : change(() => $api.put(targets, { repoIds }), reload, refusal =>
        // 400 is `mocks.targetInvalid`: a repository that was closed since the list was read.
        (refusal as { status?: number } | null)?.status === 400 ? onTargetRefused() : undefined),
    archive: () => change(() => $api.post(api.archive(mockId), {})),
    restore: () => change(() => $api.post(api.restore(mockId), {})),
    remove: () => change(() => $api.delete(path), () => undefined),
  }
}
