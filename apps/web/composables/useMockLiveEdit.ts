/**
 * The viewer's live edit switch: runs the rules of `lib/mock-live-edit` over the viewer's saves and the mock's
 * re-reads, sends what they ask for, and remembers per mock who turned it on. Off by default: each send starts a
 * paid agent turn.
 *
 * Client-only: the memory is read after mount.
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import type { MockComments, SendOutcome } from '~/composables/useMockComments'
import { unsentOf } from '~/lib/mock-comment-view'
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
  /** Reads the mock again. */
  refresh: () => Promise<void>
}

export interface MockLiveEdit {
  available: ComputedRef<boolean>
  on: ComputedRef<boolean>
  status: ComputedRef<LiveStatus>
  /** The server's message while `status` is 'refused' or 'undelivered'. Untrusted text. */
  refusal: ComputedRef<string | null>
  /** The request a held live send waits on. */
  heldRequestId: ComputedRef<string | null>
  /** The switch turned itself off while saved comments were still to be sent. */
  turnedOff: Ref<boolean>
  toggle: (value: boolean) => void
  /**
   * To be called after a save of the viewer's that leaves something to send: a new comment, a reply to an open
   * comment (with the parent's id: a reply travels with it), an edit of an open top-level comment, or a reopen.
   */
  saved: (id?: string) => void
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

/** The least time between two reads of the cost for thread changes: each is a read of the whole thread. */
const COST_READ_GAP_MS = 5000

/** Reads at once after a quiet time, else once at the end of the gap, so the last change is always covered. */
function spacedReads(read: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let readAgain = false
  const stop = (): void => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    readAgain = false
  }
  const now = (): void => {
    stop()
    timer = setTimeout(() => {
      timer = null
      if (readAgain) now()
    }, COST_READ_GAP_MS)
    void read()
  }
  const soon = (): void => {
    if (timer === null) now()
    else readAgain = true
  }
  return { now, soon, stop }
}

export function useMockLiveEdit(mockId: string, deps: MockLiveEditDeps): MockLiveEdit {
  const { t } = useI18n()
  const remembered = memory(mockId)
  const cost = spacedReads(() => deps.readCost())
  const state = shallowRef<LiveState>(LIVE_OFF)
  const mounted = ref(false)
  const requestId = ref<string | null>(null)
  const turnedOff = ref(false)
  /** Turning off makes the answer of a send still in flight stale. */
  let generation = 0
  /** At most one live send is unanswered at a time: the rules send nothing until an earlier one is. */
  let inFlight = false
  /** What the viewer saved on this page; a save with no known id means "all of it sent" cannot be told. */
  let savedIds: ReadonlySet<string | undefined> = new Set()
  /** A save can resolve after the page was left, which must start nothing. */
  let disposed = false

  // An API without `threadTurnOpen` would also send everyone's comments for `mine`, and nothing would ever be held.
  const available = computed(() => deps.userId.value !== null && deps.canComment.value && deps.canSend.value
    && deps.mock.value !== null && deps.mock.value.status !== 'ARCHIVED' && deps.mock.value.threadArchived === false
    && typeof deps.mock.value.threadTurnOpen === 'boolean')

  const unsent = (): string[] => unsentOf(deps.store.comments.value).map(entry => entry.id)
  const pending = (): string[] =>
    unsentOf(deps.store.comments.value).filter(entry => entry.pendingSend).map(entry => entry.id)

  const nothingOfMineUnsent = (): boolean => savedIds.size > 0 && !savedIds.has(undefined)
    && !unsentOf(deps.store.comments.value)
      .flatMap(entry => [entry, ...entry.replies])
      .some(entry => savedIds.has(entry.id))

  const dispatch = (event: LiveEvent): void => {
    if (disposed) return
    const step = liveStep(state.value, event)
    state.value = step.state
    if (step.effect === 'send') void send()
    else if (step.effect === 'reread') void deps.refresh()
  }

  /** The saved comments a send going out now is for, each by the top-level comment that carries it. */
  const recordedNow = (): string[] => [...savedIds].flatMap((id) => {
    if (id === undefined) return []
    const carrier = deps.store.comments.value
      .find(entry => entry.id === id || entry.replies.some(reply => reply.id === id))
    return [carrier?.id ?? id]
  })

  const done = (outcome: SendOutcome, recorded: string[]): LiveEvent => {
    if (outcome.kind === 'refused') return { type: 'sendDone', kind: 'refused', reason: outcome.error }
    if (outcome.kind === 'undelivered') {
      return { type: 'sendDone', kind: 'undelivered', reason: t('fleet.mocks.send.undelivered') }
    }
    if (outcome.kind !== 'held') return { type: 'sendDone', kind: outcome.kind }
    // The send has read the list again, so the covered comments are the ones marked now, unless that read failed.
    return { type: 'sendDone', kind: 'held', pending: outcome.unread ? null : pending(), recorded }
  }

  const send = async (): Promise<void> => {
    const started = generation
    const recorded = recordedNow()
    inFlight = true
    const outcome = await deps.store.send({ mine: true })
    inFlight = false
    if (started !== generation) {
      stale(outcome, recorded)
      return
    }
    requestId.value = outcome.kind === 'held' ? outcome.requestId : null
    dispatch(done(outcome, recorded))
  }

  /** The answer of a send made before the switch was turned off. */
  const stale = (outcome: SendOutcome, recorded: string[]): void => {
    if (outcome.kind === 'held') {
      if (!state.value.on) return
      requestId.value = outcome.requestId
      dispatch({ type: 'staleSendHeld', recorded })
    } else {
      dispatch({ type: outcome.kind === 'sent' ? 'staleSendSent' : 'staleSendFailed' })
    }
  }

  const turnOff = (): void => {
    generation += 1
    remembered.clear()
    cost.stop()
    dispatch({ type: 'turnedOff' })
  }

  /** The viewer lost the right, or the mock or thread was archived. */
  const lose = (): void => {
    if (state.value.held) turnedOff.value = true
    turnOff()
  }

  const turnOn = (): void => {
    turnedOff.value = false
    dispatch({ type: 'turnedOn', sendInFlight: inFlight })
    cost.now()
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
      if (state.value.on) lose()
    } else if (!state.value.on && remembered.read() === deps.userId.value) {
      turnOn()
    }
  })

  // Each successful read of the mock is a new object.
  watch(deps.mock, (mock) => {
    if (!mock) return
    // A read that takes the switch away must not send first.
    if (state.value.on && !available.value) lose()
    dispatch({ type: 'threadChanged', turnOpen: mock.threadTurnOpen ?? false, unsent: unsent() })
    if (state.value.on) cost.soon()
  }, { immediate: true })

  // The list changes only when a read of it succeeded.
  watch(deps.store.comments, () => {
    dispatch({ type: 'listRead', unsent: unsent(), pending: pending() })
    if (nothingOfMineUnsent()) dispatch({ type: 'nothingOfMineUnsent' })
  })

  onMounted(() => { mounted.value = true })
  onBeforeUnmount(() => {
    disposed = true
    cost.stop()
  })

  return {
    available,
    on: computed(() => state.value.on),
    status: computed(() => liveStatus(state.value)),
    refusal: computed(() => state.value.refusal),
    heldRequestId: computed(() => state.value.attempt === 'waitingApproval' ? requestId.value : null),
    turnedOff,
    toggle,
    saved: (id) => {
      savedIds = new Set([...savedIds, id])
      dispatch({ type: 'saved' })
    },
  }
}
