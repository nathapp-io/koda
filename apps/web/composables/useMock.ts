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
import type { MockApi } from '~/lib/mock-api'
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
  /** Select a new version as it arrives. Off by default. */
  follow: Ref<boolean>
  /** To be set while the person is in the middle of something a version switch would disturb. */
  followHeld: Ref<boolean>
  /** The version that will be followed once `followHeld` ends, else null. */
  followWaiting: ComputedRef<number | null>
  /** The person's own choice of a version. */
  selectVersion: (n: number) => void
  refresh: () => Promise<void>
  /** Starts over after a failed read. */
  retry: () => Promise<void>
}

export interface UseMockOptions {
  /** Called when the thread announces a change, and after a reconnect: the mock's comments may have changed. */
  onThreadChange?: () => void
  /** Called before another version is put on screen. `followed` is true only when "Follow latest" made the switch. */
  onSwitch?: (followed: boolean) => void
}

export function useMock(api: MockApi, mockId: string, options: UseMockOptions = {}): MockViewer {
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
  const follow = ref(false)
  const followHeld = ref(false)
  /** The latest version there was when the person last chose one while following: it is not followed. */
  const dismissed = ref(0)
  const toFollow = computed(() =>
    follow.value && newVersion.value !== null && newVersion.value > dismissed.value ? newVersion.value : null)
  const followWaiting = computed(() => followHeld.value ? toFollow.value : null)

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
      const document = await $api.get<string>(api.content(mockId, n), { responseType: 'text' })
      if (seq === contentSeq) show('ready', document)
    } catch (error) {
      if (seq === contentSeq) show(failureState(error))
    }
  }

  const readMock = async (): Promise<void> => {
    try {
      const loaded = await $api.get<MockDto>(api.mock(mockId))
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

  const go = (n: number): void => {
    void router.replace({ query: { ...route.query, v: String(n) } })
    void load(n)
  }

  const chosen = (): void => {
    if (follow.value && mock.value) dismissed.value = mock.value.latestVersion
  }

  const selectVersion = (n: number): void => {
    chosen()
    options.onSwitch?.(false)
    go(n)
  }

  watch(() => followHeld.value ? null : toFollow.value, (n) => {
    if (n === null) return
    options.onSwitch?.(true)
    go(n)
  })
  watch(follow, (on) => { if (!on) dismissed.value = 0 })

  const openStream = (): void => {
    const onEvent = (): void => { void refresh() }
    const onChange = (): void => {
      onEvent()
      options.onThreadChange?.()
    }
    stream = createThreadEventStream(
      api.events,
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
    if (asked === version.value) return
    chosen()
    options.onSwitch?.(false)
    void load(asked)
  })

  const start = async (): Promise<void> => {
    await refresh()
    // The mount guard keeps a late first read from opening a stream after the page was left.
    if (mounted && !stream && mock.value?.threadId && typeof EventSource !== 'undefined') openStream()
  }

  const retry = (): Promise<void> => {
    // Kept as it is once the mock is known: the read then loads the version again because the state says it failed.
    if (mock.value === null) show('loading')
    return start()
  }

  onMounted(() => {
    mounted = true
    void start()
  })

  onBeforeUnmount(() => {
    mounted = false
    stream?.close()
    stream = null
  })

  return { mock, version, html, state, newVersion, follow, followHeld, followWaiting, selectVersion, refresh, retry }
}
