import { onBeforeUnmount, onMounted } from 'vue'
import { apiPath } from '~/lib/api-path'
import { useLiveMux } from '~/composables/useLiveMux'
import { createProjectEventHub } from '~/lib/project-event-hub'
import type { ProjectEventHub } from '~/lib/project-event-hub'
import type { ProjectEventHandlers } from '~/lib/project-event-stream'
import type { RefreshOutcome } from '~/composables/useAuth'

let hub: ProjectEventHub | null = null
/**
 * The newest component's useAuth().refreshSession; the shared stream reads it when it needs to recover.
 * US-007: tri-state, so an outage keeps the stream retrying and a dead session stops it. Before any
 * component has mounted there is no session to judge, so the default fails closed.
 */
let latestRefresh: () => Promise<RefreshOutcome> = async () => 'unauthorized'

/** Created on first client mount only, so it never exists during SSR. */
function sharedHub(): ProjectEventHub {
  hub ??= createProjectEventHub({
    // US-009: the tab's one physical connection; the mux turns this URL into its `project:<slug>` channel.
    createEventSource: url => useLiveMux().createEventSource(url),
    refreshAuth: () => latestRefresh(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  })
  return hub
}

/**
 * Live updates for one project (Track 1 Slice 5). Client-only: subscribes on mount and unsubscribes on unmount.
 * Every subscriber in the tab shares one EventSource per project (S1.5 1b D246).
 */
export function useProjectEvents(slug: string, handlers: ProjectEventHandlers): void {
  const { refreshSession } = useAuth()
  let unsubscribe: (() => void) | null = null

  onMounted(() => {
    if (typeof EventSource === 'undefined') return
    latestRefresh = refreshSession
    unsubscribe = sharedHub().subscribe(apiPath`/api/projects/${slug}/events`, handlers)
  })

  onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
  })
}
