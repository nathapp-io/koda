import { watch } from 'vue'
import type { Ref } from 'vue'
import { createHandoffJobs } from '~/lib/thread-handoff-jobs'
import { threadHandoffs } from '~/lib/thread-handoffs'
import type { HandoffJobsController } from '~/lib/thread-handoff-jobs'
import type { ThreadDetailDto } from '~/lib/thread-types'

/** Reactively loads and refreshes the latest PLAN and RUN details for the current thread. */
export function useThreadHandoffJobs(
  slug: string,
  thread: Ref<ThreadDetailDto | null>,
): HandoffJobsController {
  const { $api } = useApi()
  const controller = createHandoffJobs({ slug, api: $api })
  watch(() => thread.value === null ? [] : threadHandoffs(thread.value).map(entry => entry.handoff), handoffs => {
    void controller.sync(handoffs)
  }, { immediate: true, deep: true })
  return controller
}
