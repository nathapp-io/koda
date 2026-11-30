/**
 * Fleet S5a §4 (US-003): production adapter for the thread controller.
 *
 * Owns the page's one EventSource to the thread events route and the browser timers/clock; the
 * controller itself (`~/lib/thread-controller`) stays framework-free. Client-only: `load()` then
 * `start()` on mount, `stop()` on unmount.
 */
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { isUnavailableError } from '~/composables/useApi'
import { useLiveMux } from '~/composables/useLiveMux'
import { createThreadController, type ThreadController } from '~/lib/thread-controller'
import { createThreadEventStream } from '~/lib/thread-event-stream'

export interface ProjectThreadController extends ThreadController {
  /** True while no detail has loaded and the initial read is pending. */
  loading: Ref<boolean>
  /**
   * True while a `loadThread` transcript read is pending (R3-2). The detail can arrive first and
   * clear `loading`, so the page needs this to tell "still loading" from "no messages".
   */
  transcriptLoading: Ref<boolean>
  /** True after a failed detail read, until a subsequent valid detail is loaded. */
  loadFailed: Ref<boolean>
  /** 403 and 404 share one presentation so the page does not disclose thread existence. */
  unavailable: Ref<boolean>
  /** Retry the initial/detail load while keeping the existing stream alive. */
  loadThread: () => Promise<void>
}

/** The thread page's controller: thread/messages/live state, optimistic send and actions. */
export function useThread(slug: string, threadId: string): ProjectThreadController {
  const { $api } = useApi()
  const { refreshSession } = useAuth()
  // True between onMounted and onBeforeUnmount; guards the load()/start() chain so an unmount
  // that races the in-flight load cannot reopen the stream after stop().
  let mounted = false
  const controller = createThreadController({
    api: $api,
    slug,
    threadId,
    openStream: (handlers) =>
      createThreadEventStream(
        apiPath`/api/projects/${slug}/threads/${threadId}/events`,
        handlers,
        {
          // US-009: the tab's one physical connection; the mux turns this URL into its thread channel.
          createEventSource: (url) => useLiveMux().createEventSource(url),
          refreshAuth: () => refreshSession(),
          setTimer: (fn, ms) => setTimeout(fn, ms),
          clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        },
      ),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  })

  const loading = ref(true)
  const transcriptLoading = ref(true)
  const loadFailed = ref(false)
  const unavailable = ref(false)

  const loadThread = async (): Promise<void> => {
    loading.value = true
    // A retry re-reads the transcript too; the page only shows the spinner while no message is loaded.
    transcriptLoading.value = true
    try {
      await controller.load()
      loadFailed.value = false
      unavailable.value = false
    } catch (error) {
      loadFailed.value = true
      // The API answers a refused permission with `ret: 40003` (HTTP 403) and an unknown/foreign thread with
      // `ret: 404`: both must look the same here, so this never discloses whether a forbidden thread exists.
      // `useApi` normalizes an enveloped failure into an `ApiError` carrying both the envelope code and the
      // HTTP status, and a failure that never reached the envelope keeps only its status (see the helper).
      unavailable.value = isUnavailableError(error)
    } finally {
      loading.value = false
      transcriptLoading.value = false
    }
  }

  // Stream-triggered detail reads bypass loadThread. A valid live snapshot supersedes any old error.
  watch(controller.thread, (detail) => {
    if (detail !== null) {
      loadFailed.value = false
      unavailable.value = false
      loading.value = false
    }
  })

  onMounted(() => {
    if (typeof EventSource === 'undefined') return
    mounted = true
    // A failed initial load is visible but must not prevent the single live subscription from opening.
    // The mount guard also prevents an in-flight read from reopening the stream after unmount.
    void loadThread().then(() => {
      if (mounted) controller.start()
    })
  })

  onBeforeUnmount(() => {
    mounted = false
    controller.stop()
  })

  return { ...controller, loading, transcriptLoading, loadFailed, unavailable, loadThread }
}