import {
  MUX_CLOSED,
  MUX_OPEN,
  muxChannelForUrl,
  muxEventName,
  muxUrl,
} from '~/lib/live-mux-contract'
import { EVENT_SOURCE_CLOSED, type EventSourceLike } from '~/lib/project-event-stream'

export interface LiveMuxDeps {
  createEventSource: (url: string) => EventSourceLike
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

export interface LiveMux {
  createEventSource: (url: string) => EventSourceLike
}

type LiveListener = (ev: { data: string }) => void

/** One virtual source: the tab's view of one channel of the shared physical connection. */
interface VirtualSourceState {
  readonly channel: string
  readyState: number
  onopen: ((ev: unknown) => void) | null
  onerror: ((ev: unknown) => void) | null
  listeners: Record<string, LiveListener[]>
  addEventListener: (type: string, listener: LiveListener) => void
  close: () => void
}

interface PhysicalSource {
  source: EventSourceLike
  /** The channels the physical connection carries, sorted. */
  readonly channels: readonly string[]
  /** Channels whose open control frame has arrived on this connection. */
  readonly openedChannels: Set<string>
  /** Wire event names already registered on the physical source, so each is registered once. */
  readonly events: Set<string>
}

/**
 * US-005: one physical `/api/live` connection per tab, with a virtual `EventSourceLike` per channel.
 *
 * A channel-set change (a virtual source opening or closing) is coalesced with the zero-delay timer, so the
 * several streams one page opens in its setup produce one connection. Framework-free: the caller injects the
 * physical `EventSource` factory and the timer, exactly as the stream clients do.
 */
export function createLiveMux(deps: LiveMuxDeps): LiveMux {
  let sources: readonly VirtualSourceState[] = []
  let physical: PhysicalSource | null = null
  let timer: unknown = null
  const lateJoinOwners = new Map<VirtualSourceState, readonly VirtualSourceState[]>()

  const closePhysical = (): void => {
    physical?.source.close()
    physical = null
  }

  /** Virtual sources of one channel that have not been closed, so the only ones an event may reach. */
  const openSources = (channel: string): readonly VirtualSourceState[] =>
    sources.filter((s) => s.channel === channel && s.readyState !== EVENT_SOURCE_CLOSED)

  /** The channels the connection must carry: those that still have at least one open virtual source. */
  const channelsInUse = (): readonly string[] => {
    const channels = new Set<string>()
    for (const source of sources) {
      if (source.readyState !== EVENT_SOURCE_CLOSED) channels.add(source.channel)
    }
    return [...channels].sort()
  }

  const dispatch = (channel: string, type: string, data: string): void => {
    for (const target of openSources(channel)) {
      // The state change comes first: a stream client reads readyState inside its onopen / onerror.
      if (type === MUX_OPEN) {
        physical?.openedChannels.add(channel)
        target.readyState = 1
        target.onopen?.({})
      }
      else if (type === MUX_CLOSED) {
        target.readyState = EVENT_SOURCE_CLOSED
        target.onerror?.({})
      }
      for (const listener of target.listeners[type] ?? []) listener({ data })
    }
  }

  /**
   * Registers one wire event name on the current physical source. The handler reads the registry at dispatch
   * time, so a listener added later reaches the physical source through this same registration (US-005 AC-4).
   */
  const listen = (channel: string, type: string): void => {
    if (!physical) return
    const name = muxEventName(channel, type)
    if (physical.events.has(name)) return
    physical.events.add(name)
    physical.source.addEventListener(name, (ev) => dispatch(channel, type, ev.data))
  }

  /** Closes the current connection and opens one carrying the channels that still have an open source. */
  const reconnect = (): void => {
    const channels = channelsInUse()
    const oldChannels = physical?.channels ?? []
    // Existing channels must observe a reconnect before their old transport closes. A newly
    // added channel has no connection to recover, and closed virtual sources are excluded.
    const ownersToReset = new Set([
      ...sources.filter((source) => oldChannels.includes(source.channel) && channels.includes(source.channel)),
      ...[...lateJoinOwners.values()].flat(),
    ])
    for (const owner of ownersToReset) {
      if (owner.readyState === EVENT_SOURCE_CLOSED || !sources.includes(owner)) continue
      owner.readyState = 0
      owner.onerror?.({})
    }
    lateJoinOwners.clear()
    closePhysical()
    if (channels.length === 0) return
    physical = { source: deps.createEventSource(muxUrl(channels)), channels, openedChannels: new Set(), events: new Set() }
    for (const channel of physical.channels) {
      // The control frames drive every virtual source's state, whether or not it listens for them.
      listen(channel, MUX_OPEN)
      listen(channel, MUX_CLOSED)
    }
    for (const state of sources) {
      if (state.readyState === EVENT_SOURCE_CLOSED) continue
      for (const type of Object.keys(state.listeners)) listen(state.channel, type)
    }
    const connection = physical
    connection.source.onerror = () => {
      if (physical !== connection) return
      const terminal = connection.source.readyState === EVENT_SOURCE_CLOSED
      for (const state of sources) {
        if (!terminal && state.readyState === EVENT_SOURCE_CLOSED) continue
        state.readyState = terminal ? EVENT_SOURCE_CLOSED : 0
        state.onerror?.({})
      }
      // A terminal transport cannot reconnect itself. Forget it so the next virtual source
      // schedules a fresh connection, while leaving the current closed sources terminal.
      if (terminal) physical = null
    }
  }

  const schedule = (): void => {
    if (timer !== null) return
    timer = deps.setTimer(() => {
      timer = null
      const currentChannels = channelsInUse()
      const connectedChannels = physical?.channels ?? []
      const changed = currentChannels.length !== connectedChannels.length
        || currentChannels.some((channel, index) => channel !== connectedChannels[index])
      if (changed || lateJoinOwners.size > 0 || (!physical && currentChannels.length > 0)) reconnect()
    }, 0)
  }

  const createVirtualSource = (channel: string): VirtualSourceState => {
    const state: VirtualSourceState = {
      channel,
      readyState: 0,
      onopen: null,
      onerror: null,
      listeners: {},
      addEventListener: (type, listener) => {
        state.listeners = { ...state.listeners, [type]: [...(state.listeners[type] ?? []), listener] }
        listen(channel, type)
      },
      close: () => {
        if (state.readyState === EVENT_SOURCE_CLOSED) return
        state.readyState = EVENT_SOURCE_CLOSED
        lateJoinOwners.delete(state)
        sources = sources.filter((s) => s !== state)
        if (!openSources(channel).length) schedule()
      },
    }
    return state
  }

  return {
    createEventSource: (url) => {
      const channel = muxChannelForUrl(url)
      // A URL with no channel is not a live stream: the caller gets a real EventSource, unchanged.
      if (channel === null) return deps.createEventSource(url)
      const existingOwners = openSources(channel)
      const alreadyConnected = physical?.channels.includes(channel) ?? false
      const channelWasOpened = physical?.openedChannels.has(channel) ?? false
      const state = createVirtualSource(channel)
      sources = [...sources, state]
      if (alreadyConnected && channelWasOpened) {
        lateJoinOwners.set(state, existingOwners)
        schedule()
      }
      else if ((!alreadyConnected && existingOwners.length === 0) || !physical) {
        schedule()
      }
      return state
    },
  }
}
