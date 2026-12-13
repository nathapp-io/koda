import { ref, shallowRef } from 'vue'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import { firstMessageBody } from '~/lib/thread-create'
import { extractApiError } from '~/composables/useApi'

/**
 * A successful creation and its initial send are separate requests. Keep the same client message ID
 * on retry, even if the original response was lost. Never retry creation or an approval-held send.
 */
export function useThreadOpening(project?: string) {
  const { $api } = useApi()
  const { t } = useI18n()
  const toast = useAppToast()
  const failed = shallowRef<{ path: string, message: NonNullable<ReturnType<typeof firstMessageBody>>, error: string }>()
  const retrying = ref(false)

  function destination(path: string) {
    return project ? path.slice('/projects'.length) : path
  }

  async function send(path: string, message: NonNullable<ReturnType<typeof firstMessageBody>>) {
    try {
      const answer = await $api.post<unknown>(path + '/messages', message)
      if (pendingApproval(answer, project ? 'thread.message.send' : 'thread.workspace.message.send')) {
        toast.success(t('fleet.threads.new.firstMessageApproval', { id: answer.id }))
      }
    } catch (error: unknown) {
      const text = t('fleet.threads.new.firstMessageFailed', { error: extractApiError(error) })
      failed.value = { path, message, error: text }
      toast.error(text)
      return
    }
    failed.value = undefined
    await navigateTo(destination(path))
  }

  async function retry() {
    if (!failed.value || retrying.value) return
    retrying.value = true
    try {
      await send(failed.value.path, failed.value.message)
    } finally {
      retrying.value = false
    }
  }

  async function open(id: string, text: string, images: string[]) {
    const path = project ? apiPath`/projects/${project}/threads/${id}` : apiPath`/threads/${id}`
    const message = firstMessageBody(text, images)
    if (message) await send(path, message)
    else await navigateTo(destination(path))
  }
  return { open, retry, failed, retrying, destination }
}
