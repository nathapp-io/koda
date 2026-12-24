/**
 * The viewer's live edit switch: runs the rules of `lib/mock-live-edit` over the viewer's saves and the mock's
 * re-reads, sends what they ask for, and remembers per mock who turned it on. Off by default: each send starts a
 * paid agent turn.
 *
 * Client-only: the memory is read after mount.
 */
import { computed, onMounted, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import type { MockComments, SendOutcome } from '~/composables/useMockComments'
import { unsentMine } from '~/lib/mock-comment-view'
import { LIVE_OFF, liveStatus, liveStep, type LiveEvent, type LiveState, type LiveStatus } from '~/lib/mock-live-edit'
import type { MockDto } from '~/lib/mock-types'

export interface MockLiveEditDeps {
  store: Pick<MockComments, 'comments' | 'send'>
  mock: Ref<MockDto | null>
  userId: Ref<string | null>
  canComment: Ref<boolean>
  canSend: Ref<boolean>
  /** Reads the thread for the cost shown beside the switch. */
  readCost: () => Promise<void>
}

export interface MockLiveEdit {
  available: ComputedRef<boolean>
  on: ComputedRef<boolean>
  status: ComputedRef<LiveStatus>
  /** The server's message while `status` is 'refused'. Untrusted text. */
  refusal: ComputedRef<string | null>
  toggle: (value: boolean) => void
  /** To be called after the viewer's own create, reply, edit or reopen succeeded. */
  saved: () => void
}

/** Storage is optional (SSR and privacy modes may refuse it): the switch then lasts as long as the page. */
function memory(mockId: string) {
  const key = `koda.mock.live.${mockId}`
  const use = <T>(call: (storage: Storage) => T): T | null => {
    try {
      return typeof localStorage === 'undefined' ? null : call(localStorage)
    } catch {
      return null
    }
  }
  return {
    read: () => use(storage => storage.getItem(key)),
    write: (userId: string) => use(storage => storage.setItem(key, userId)),
    clear: () => use(storage => storage.removeItem(key)),
  }
}

export function useMockLiveEdit(_slug: string, mockId: string, deps: MockLiveEditDeps): MockLiveEdit {
  const { t } = useI18n()
  const remembered = memory(mockId)
  const state = shallowRef<LiveState>(LIVE_OFF)
  const mounted = ref(false)
  /** Turning off makes the answer of a send still in flight stale. */
  let generation = 0

  const available = computed(() => deps.userId.value !== null && deps.canComment.value && deps.canSend.value
    && deps.mock.value !== null && deps.mock.value.status !== 'ARCHIVED' && deps.mock.value.threadArchived === false)

  const ownPending = (): number =>
    unsentMine(deps.store.comments.value, deps.userId.value).filter(entry => entry.pendingSend).length

  const dispatch = (event: LiveEvent): void => {
    const step = liveStep(state.value, event)
    state.value = step.state
    if (step.effect === 'send') void send()
  }

  const done = (outcome: SendOutcome): LiveEvent => {
    if (outcome.kind === 'refused') return { type: 'sendDone', kind: 'refused', reason: outcome.error }
    if (outcome.kind === 'undelivered') {
      return { type: 'sendDone', kind: 'refused', reason: t('fleet.mocks.send.undelivered') }
    }
    return { type: 'sendDone', kind: outcome.kind }
  }

  const send = async (): Promise<void> => {
    const started = generation
    const outcome = await deps.store.send({ mine: true, userId: deps.userId.value })
    if (started === generation) dispatch(done(outcome))
  }

  const turnOff = (): void => {
    generation += 1
    remembered.clear()
    dispatch({ type: 'turnedOff' })
  }

  const turnOn = (): void => {
    dispatch({ type: 'turnedOn' })
    void deps.readCost()
  }

  const toggle = (value: boolean): void => {
    if (!value) {
      turnOff()
      return
    }
    const userId = deps.userId.value
    if (!available.value || userId === null || state.value.on) return
    remembered.write(userId)
    turnOn()
  }

  watch([mounted, available], ([isMounted, isAvailable]) => {
    if (!isMounted) return
    if (!isAvailable) {
      if (state.value.on) turnOff()
    } else if (!state.value.on && remembered.read() === deps.userId.value) {
      turnOn()
    }
  })

  // Each successful read of the mock is a new object.
  watch(deps.mock, (mock) => {
    if (!mock) return
    // A read that takes the switch away must not send first.
    if (state.value.on && !available.value) turnOff()
    dispatch({ type: 'threadChanged', turnOpen: mock.threadTurnOpen ?? false, ownPending: ownPending() })
    if (state.value.on) void deps.readCost()
  }, { immediate: true })

  watch(deps.store.comments, () => dispatch({ type: 'listRead', ownPending: ownPending() }))

  onMounted(() => { mounted.value = true })

  return {
    available,
    on: computed(() => state.value.on),
    status: computed(() => liveStatus(state.value)),
    refusal: computed(() => state.value.refusal),
    toggle,
    saved: () => dispatch({ type: 'saved' }),
  }
}
