/**
 * The mocks of one project thread: read on mount and again on every live event of the thread (the
 * same stream and multiplexer the thread page uses).
 *
 * A refused read (no `mock.read`) leaves the list empty and says nothing: mocks are an addition to
 * the thread, never a reason to show it as failed.
 */
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { isUnavailableError } from '~/composables/useApi'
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

  const read = async (): Promise<void> => {
    try {
      mocks.value = await $api.get<MockDto[]>(apiPath`/projects/${slug}/threads/${threadId}/mocks`)
    } catch (error) {
      // Any other failure keeps the list on screen; the next live event reads it again.
      if (isUnavailableError(error)) mocks.value = []
    }
  }

  /** One read at a time; calls that arrive during a read ask for exactly one more. */
  const load = (): Promise<void> => {
    if (loading) {
      loadAgain = true
      return loading
    }
    loading = (async () => {
      do {
        loadAgain = false
        await read()
      } while (loadAgain)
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
      { onMessage: onEvent, onThread: onEvent, onResync: onEvent, onLiveChange: () => undefined },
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
