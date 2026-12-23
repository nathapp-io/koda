/**
 * The viewer's state for one mock: the mock and its versions, the shown version's document, and the
 * mock's thread live events (the same stream and multiplexer the thread page uses; the comments reload
 * through `onThreadChange` rather than a second connection).
 *
 * Client-only: everything is read on mount. The document is untrusted model output; it is only ever
 * handed on as text, to be shown by `MockFrame`.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import { extractErrorStatus, isUnavailableError } from '~/composables/useApi'
import { useLiveMux } from '~/composables/useLiveMux'
import { apiPath } from '~/lib/api-path'
import type { MockDto } from '~/lib/mock-types'
import { createThreadEventStream } from '~/lib/thread-event-stream'

export type MockState = 'loading' | 'ready' | 'expired' | 'notFound' | 'error'

export interface MockViewer {
  mock: Ref<MockDto | null>
  /** The shown version number; null until the mock has loaded. */
  version: Ref<number | null>
  /** The shown version's document; empty unless `state` is 'ready'. */
  html: Ref<string>
  state: Ref<MockState>
  /** A version that arrived while the page was open and was not chosen yet, else null. */
  newVersion: ComputedRef<number | null>
  selectVersion: (n: number) => void
  refresh: () => Promise<void>
}

export interface UseMockOptions {
  /** Called when the thread announces a change, and after a reconnect: the mock's comments may have changed. */
  onThreadChange?: () => void
}

export function useMock(slug: string, mockId: string, options: UseMockOptions = {}): MockViewer {
  const { $api } = useApi()
  const { refreshSession } = useAuth()
  const route = useRoute()
  const router = useRouter()

  const mock = ref<MockDto | null>(null)
  const version = ref<number | null>(null)
  const html = ref('')
  const state = ref<MockState>('loading')
  /** The newest version the person has been shown or has chosen. */
  const knownLatest = ref(0)
  const newVersion = computed(() =>
    mock.value && mock.value.latestVersion > knownLatest.value ? mock.value.latestVersion : null)

  let mounted = false
  let stream: { close: () => void } | null = null
  // Only the newest content request may change the page.
  let contentSeq = 0
  let refreshing: Promise<void> | null = null
  let refreshAgain = false

  const show = (next: MockState, document = ''): void => {
    html.value = document
    state.value = next
  }

  const failureState = (error: unknown): MockState => {
    if (extractErrorStatus(error) === 410) return 'expired'
    return isUnavailableError(error) ? 'notFound' : 'error'
  }

  /** The `?v=` version when the mock has it, else the latest. */
  const requestedVersion = (loaded: MockDto): number => {
    const asked = Number(route.query.v)
    return loaded.versions.some(entry => entry.version === asked) ? asked : loaded.latestVersion
  }

  const load = async (n: number): Promise<void> => {
    const seq = ++contentSeq
    version.value = n
    knownLatest.value = Math.max(knownLatest.value, n)
    if (mock.value?.versions.find(entry => entry.version === n)?.expired) {
      show('expired')
      return
    }
    show('loading')
    try {
      const document = await $api.get<string>(
        apiPath`/projects/${slug}/mocks/${mockId}/versions/${n}/content`,
        { responseType: 'text' },
      )
      if (seq === contentSeq) show('ready', document)
    } catch (error) {
      if (seq === contentSeq) show(failureState(error))
    }
  }

  const readMock = async (): Promise<void> => {
    try {
      const loaded = await $api.get<MockDto>(apiPath`/projects/${slug}/mocks/${mockId}`)
      mock.value = loaded
      if (version.value === null) {
        knownLatest.value = loaded.latestVersion
        await load(requestedVersion(loaded))
      } else if (loaded.versions.find(entry => entry.version === version.value)?.expired) {
        contentSeq += 1
        show('expired')
      } else if (state.value === 'error') {
        await load(version.value)
      }
    } catch (error) {
      const failed = failureState(error)
      // A failed background read keeps what is on screen, unless the mock is gone for this person.
      if (mock.value !== null && failed !== 'notFound') return
      contentSeq += 1
      show(failed)
    }
  }

  /** One read at a time; events that arrive during a read ask for exactly one more. */
  const refresh = (): Promise<void> => {
    if (refreshing) {
      refreshAgain = true
      return refreshing
    }
    refreshing = (async () => {
      do {
        refreshAgain = false
        await readMock()
      } while (refreshAgain)
      refreshing = null
    })()
    return refreshing
  }

  const selectVersion = (n: number): void => {
    void router.replace({ query: { ...route.query, v: String(n) } })
    void load(n)
  }

  const follow = (threadId: string): void => {
    const onEvent = (): void => { void refresh() }
    const onChange = (): void => {
      onEvent()
      options.onThreadChange?.()
    }
    stream = createThreadEventStream(
      apiPath`/api/projects/${slug}/threads/${threadId}/events`,
      { onMessage: onEvent, onThread: onChange, onResync: onChange, onLiveChange: () => undefined },
      {
        createEventSource: url => useLiveMux().createEventSource(url),
        refreshAuth: () => refreshSession(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
    )
  }

  // Back, forward or a link can change `?v=` without the select.
  watch(() => route.query.v, () => {
    if (!mock.value) return
    const asked = requestedVersion(mock.value)
    if (asked !== version.value) void load(asked)
  })

  onMounted(() => {
    mounted = true
    void refresh().then(() => {
      const threadId = mock.value?.threadId
      // The mount guard keeps a late first read from opening a stream after the page was left.
      if (mounted && threadId && typeof EventSource !== 'undefined') follow(threadId)
    })
  })

  onBeforeUnmount(() => {
    mounted = false
    stream?.close()
    stream = null
  })

  return { mock, version, html, state, newVersion, selectVersion, refresh }
}
