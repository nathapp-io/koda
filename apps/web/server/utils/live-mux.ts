/**
 * One merged live (SSE) stream per tab (R3-1). Every requested channel opens its
 * own API stream, reusing the abort-on-disconnect proxy core; their frames are
 * renamed to `<channel>/<type>` and written into one `text/event-stream` body,
 * surrounded by the `<channel>/@open` and `<channel>/@closed` control frames the
 * route and the browser multiplexer rely on.
 *
 * Kept free of Nitro auto-import globals so unit tests can import it directly.
 */
import { MUX_CLOSED, MUX_OPEN, muxEventName, upstreamPathForChannel } from '../../lib/live-mux-contract'
import { openLiveUpstreamUrl } from './live-proxy'
import { resolveProxyTarget } from './proxy-target'

export interface LiveMuxRequest {
  channels: readonly string[]
  cookie: string | undefined
  apiInternalUrl: string
  onClientClose: (cb: () => void) => void
  fetchImpl?: typeof fetch
}

const FRAME_BOUNDARY = '\n\n'
const EVENT_PREFIX = 'event:'
const CONTROL_DATA = '{}'
const ENCODER = new TextEncoder()

function controlFrame(event: string, data: string): Uint8Array {
  return ENCODER.encode(`event: ${event}\ndata: ${data}${FRAME_BOUNDARY}`)
}

/**
 * Rename the frame's `event: <type>` line to `event: <channel>/<type>`. Every other
 * line (`id:`, `data:`, comments) is forwarded verbatim; a frame without an
 * `event:` line becomes a frame no client listens for, exactly as upstream sent it.
 */
function renameFrame(channel: string, rawFrame: string): string {
  return rawFrame
    .split('\n')
    .map((line) => {
      if (!line.startsWith(EVENT_PREFIX)) return line
      const type = line.slice(EVENT_PREFIX.length).trim()
      return `event: ${muxEventName(channel, type)}`
    })
    .join('\n')
}

interface MuxState {
  ended: boolean
  cancelled: boolean
  closedChannels: number
}

export function openLiveMux(req: LiveMuxRequest): ReadableStream<Uint8Array> {
  // One registrar per upstream: openLiveUpstreamUrl calls it once with its abort
  // callback, so the merged stream can abort every channel from one client-close.
  const upstreamClosers: Array<() => void> = []
  const state: MuxState = { ended: false, cancelled: false, closedChannels: 0 }
  const total = req.channels.length

  const abortUpstreams = (): void => {
    for (const close of upstreamClosers) close()
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (bytes: Uint8Array): void => {
        if (state.cancelled || state.ended) return
        controller.enqueue(bytes)
      }

      const writeFrame = (text: string): void => {
        write(ENCODER.encode(text))
      }

      const end = (): void => {
        if (state.ended) return
        state.ended = true
        // A cancelled stream is already closed by its consumer; closing it again throws.
        if (!state.cancelled) controller.close()
      }

      const closeChannel = (channel: string, status: number): void => {
        write(controlFrame(muxEventName(channel, MUX_CLOSED), JSON.stringify({ status })))
        state.closedChannels += 1
        if (state.closedChannels >= total) end()
      }

      // Write only the whole frames the buffer holds, keeping the remainder for the
      // next chunk: an upstream frame may be split at any byte.
      const flushFrames = (channel: string, buffer: string): string => {
        let rest = buffer
        let boundary = rest.indexOf(FRAME_BOUNDARY)
        while (boundary >= 0) {
          const rawFrame = rest.slice(0, boundary + FRAME_BOUNDARY.length)
          rest = rest.slice(boundary + FRAME_BOUNDARY.length)
          writeFrame(renameFrame(channel, rawFrame))
          boundary = rest.indexOf(FRAME_BOUNDARY)
        }
        return rest
      }

      const pump = async (channel: string): Promise<void> => {
        const path = upstreamPathForChannel(channel)
        if (!path) {
          // The route validates channels before it calls this; an unmapped one is
          // refused like an upstream refusal so its channel closes and counts.
          closeChannel(channel, 400)
          return
        }

        const result = await openLiveUpstreamUrl(
          resolveProxyTarget(path, { apiInternalUrl: req.apiInternalUrl }),
          {
            cookie: req.cookie,
            onClientClose: (cb) => { upstreamClosers.push(cb) },
            fetchImpl: req.fetchImpl,
          },
        )
        if (result.kind === 'error') {
          closeChannel(channel, result.status)
          return
        }

        write(controlFrame(muxEventName(channel, MUX_OPEN), CONTROL_DATA))
        const reader = result.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buffer = flushFrames(channel, buffer + decoder.decode(value, { stream: true }))
          }
        }
        catch {
          // A body that errors — including the abort on client close — ends the
          // channel exactly as a body that ends does: @closed 502.
          closeChannel(channel, 502)
          return
        }
        // A trailing partial frame could not be completed; the @closed that follows
        // tells the client to reconnect anyway.
        closeChannel(channel, 502)
      }

      if (total === 0) {
        end()
      }
      else {
        for (const channel of req.channels) {
          void pump(channel).catch(() => { closeChannel(channel, 502) })
        }
      }

      // openLiveUpstreamUrl registers its abort synchronously, before its fetch, so
      // every closer is collected by now: one client-close registration covers them all.
      req.onClientClose(abortUpstreams)
    },

    cancel() {
      state.cancelled = true
      abortUpstreams()
    },
  })
}
