/**
 * agent-accounts US-006: the Key step's "has it signed in yet?" check.
 *
 * The API's `lastUsedAt` moves when the new key is first used, and there is no push channel for it, so
 * the dialog re-reads the account on a bounded timer of its own: one read every
 * `FIRST_SIGN_IN_POLL_MS`, at most `FIRST_SIGN_IN_MAX_POLLS` reads (ten minutes).
 *
 * Deliberately not `useVisiblePolling`: that one skips ticks while the tab is hidden, and a person who
 * switched tabs to paste the snippet into their agent comes back to a check that never ran.
 *
 * The chain is a `setTimeout` chain rather than an interval: a read that has not answered yet must not
 * be raced by the next one, so the next timer is only scheduled once the read settled — and only if
 * the chain is still the current one (`generation`). That is what keeps an obsolete answer from
 * scheduling another poll after `stop()`, a close, an unmount or a different slug.
 */
import { getCurrentScope, onScopeDispose, ref, watch } from 'vue'
import type { Ref } from 'vue'
import { apiPath } from '~/lib/api-path'

/** How long between two account reads. */
export const FIRST_SIGN_IN_POLL_MS = 5_000
/** How many reads happen before the check gives up and offers a manual one (10 minutes at 5 s). */
export const FIRST_SIGN_IN_MAX_POLLS = 120

/** `waiting` until a read answers a sign-in; `stopped` once the bound is reached. */
export type FirstSignInState = 'waiting' | 'signedIn' | 'stopped'

export interface FirstSignIn {
  state: Ref<FirstSignInState>
  /** Poll again from zero, after the bound was reached (`stopped`). */
  restart: () => void
  /** Dispose the chain now (Done, close, unmount). `state` is left as it was. */
  stop: () => void
}

/** The agent fields this check reads: `GET /agents/:slug` answers `lastUsedAt` null until first use. */
interface AgentReadAnswer {
  lastUsedAt?: unknown
}

export function useFirstSignIn(slug: Ref<string | null>): FirstSignIn {
  const { $api } = useApi()
  const state = ref<FirstSignInState>('waiting')
  let timer: ReturnType<typeof setTimeout> | null = null
  /** The slug the running chain reads; null while nothing is being polled. */
  let polling: string | null = null
  /** Bumped by every start and every stop: a read started under an older one is obsolete. */
  let generation = 0
  /** Reads started by the current chain, failures included. */
  let reads = 0

  function clearTimer(): void {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  function stop(): void {
    // Bumping the generation first is what invalidates a read that is already in flight: its answer
    // must not schedule the next timer once this returned.
    generation += 1
    clearTimer()
    polling = null
  }

  function schedule(): void {
    const started = generation
    timer = setTimeout(() => {
      timer = null
      void read(started)
    }, FIRST_SIGN_IN_POLL_MS)
  }

  function begin(target: string): void {
    stop()
    polling = target
    reads = 0
    state.value = 'waiting'
    schedule()
  }

  async function read(started: number): Promise<void> {
    const target = polling
    if (target === null) return
    reads += 1
    let signedIn = false
    try {
      const answer = await $api.get<AgentReadAnswer>(apiPath`/agents/${target}`)
      signedIn = answer?.lastUsedAt !== null && answer?.lastUsedAt !== undefined
    }
    catch {
      // A failed read is not shown to the person and is not retried sooner: it counts toward the
      // bound like the rest, so a broken network cannot turn into an endless poll.
    }
    // The chain stopped, restarted or moved to another slug while this read was open: the answer is
    // obsolete and must neither write a state nor schedule another read.
    if (started !== generation) return
    if (signedIn) {
      state.value = 'signedIn'
      stop()
      return
    }
    if (reads >= FIRST_SIGN_IN_MAX_POLLS) {
      state.value = 'stopped'
      stop()
      return
    }
    schedule()
  }

  function restart(): void {
    const target = slug.value
    if (target === null) return
    begin(target)
  }

  watch(slug, (target) => {
    if (target === null) {
      stop()
      return
    }
    begin(target)
  }, { immediate: true })

  // An unmount is a stop: without this the chain would keep reading an account nobody is watching.
  if (getCurrentScope()) onScopeDispose(stop)

  return { state, restart, stop }
}
