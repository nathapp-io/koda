/**
 * The mocks of one thread: read on mount and again on the thread's `thread` and resync live events. Publishing a mock
 * emits `thread`; message events change no mock. `door` says where the list and the events are. A page that already
 * holds the thread's stream hands its subscription in, and no stream is opened here.
 *
 * A refused read (no `mock.read`, or `mock.workspace.read`) leaves the list empty and says nothing: mocks are an
 * addition to the thread, never a reason to show it as failed. After a 403 nothing is read again.
 */
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { extractErrorStatus, isUnavailableError } from '~/composables/useApi'
import { useLiveMux } from '~/composables/useLiveMux'
import type { MockApi } from '~/lib/mock-api'
import type { MockDto } from '~/lib/mock-types'
import { createThreadEventStream } from '~/lib/thread-event-stream'

export interface ThreadMocks {
  mocks: Ref<MockDto[]>
  load: () => Promise<void>
}

export interface ThreadMocksOptions {
  /** Whether the person may read the list, where the page knows; nothing is requested while it answers false. */
  allowed?: () => boolean
  /** The page's own thread events: calls `listener` on each change and returns the unsubscribe. */
  subscribe?: (listener: () => void) => () => void
}

export function useThreadMocks(door: Pick<MockApi, 'threadList' | 'events'>, options: ThreadMocksOptions = {}): ThreadMocks {
  const { $api } = useApi()
  const { refreshSession } = useAuth()
  const allowed = options.allowed ?? (() => true)
  const mocks = ref<MockDto[]>([])
  let unsubscribe: (() => void) | null = null
  let loading: Promise<void> | null = null
  let loadAgain = false
  let refused = false

  const read = async (): Promise<void> => {
    try {
      mocks.value = await $api.get<MockDto[]>(door.threadList)
    } catch (error) {
      // Any other failure keeps the list on screen; the next live event reads it again.
      if (isUnavailableError(error)) mocks.value = []
      // A 403 is this viewer's permission, which no thread event changes.
      if (extractErrorStatus(error) === 403) refused = true
    }
  }

  /** One read at a time; calls that arrive during a read ask for exactly one more. */
  const load = (): Promise<void> => {
    if (refused || !allowed()) return Promise.resolve()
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

  // Permission keys arrive after the page is up.
  watch(allowed, (may) => { if (may) void load() })

  const openStream = (onEvent: () => void): (() => void) => {
    const stream = createThreadEventStream(
      door.events,
      { onThread: onEvent, onResync: onEvent, onLiveChange: () => undefined },
      {
        createEventSource: url => useLiveMux().createEventSource(url),
        refreshAuth: () => refreshSession(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
    )
    return () => stream.close()
  }

  onMounted(() => {
    void load()
    if (typeof EventSource === 'undefined') return
    const onEvent = (): void => { void load() }
    unsubscribe = options.subscribe ? options.subscribe(onEvent) : openStream(onEvent)
  })

  onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
  })

  return { mocks, load }
}
