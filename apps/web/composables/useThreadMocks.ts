/**
 * The mocks of one project thread: read on mount and again on the thread's `thread` and resync live
 * events (the same stream and multiplexer the thread page uses). Publishing a mock emits `thread`;
 * message events change no mock.
 *
 * A refused read (no `mock.read`) leaves the list empty and says nothing: mocks are an addition to
 * the thread, never a reason to show it as failed. After a 403 nothing is read again.
 */
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { extractErrorStatus, isUnavailableError } from '~/composables/useApi'
import { useLiveMux } from '~/composables/useLiveMux'
import { apiPath } from '~/lib/api-path'
import type { MockDto } from '~/lib/mock-types'
import { createThreadEventStream } from '~/lib/thread-event-stream'

export interface ThreadMocks {
  mocks: Ref<MockDto[]>
  load: () => Promise<void>
}

export function useThreadMocks(slug: string, threadId: string): ThreadMocks {
  const { $api } = useApi()
  const { refreshSession } = useAuth()
  const mocks = ref<MockDto[]>([])
  let stream: { close: () => void } | null = null
  let loading: Promise<void> | null = null
  let loadAgain = false
  let refused = false

  const read = async (): Promise<void> => {
    try {
      mocks.value = await $api.get<MockDto[]>(apiPath`/projects/${slug}/threads/${threadId}/mocks`)
    } catch (error) {
      // Any other failure keeps the list on screen; the next live event reads it again.
      if (isUnavailableError(error)) mocks.value = []
      // A 403 is this viewer's permission, which no thread event changes.
      if (extractErrorStatus(error) === 403) refused = true
    }
  }

  /** One read at a time; calls that arrive during a read ask for exactly one more. */
  const load = (): Promise<void> => {
    if (refused) return Promise.resolve()
    if (loading) {
      loadAgain = true
      return loading
    }
    loading = (async () => {
      do {
        loadAgain = false
        await read()
      } while (loadAgain && !refused)
      loading = null
    })()
    return loading
  }

  onMounted(() => {
    void load()
    if (typeof EventSource === 'undefined') return
    const onEvent = (): void => { void load() }
    stream = createThreadEventStream(
      apiPath`/api/projects/${slug}/threads/${threadId}/events`,
      { onThread: onEvent, onResync: onEvent, onLiveChange: () => undefined },
      {
        createEventSource: url => useLiveMux().createEventSource(url),
        refreshAuth: () => refreshSession(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
    )
  })

  onBeforeUnmount(() => {
    stream?.close()
    stream = null
  })

  return { mocks, load }
}
