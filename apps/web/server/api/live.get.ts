import { parseMuxChannels } from '../../lib/live-mux-contract'
import { LIVE_STREAM_HEADERS } from '../utils/live-proxy'
import { openLiveMux } from '../utils/live-mux'

export default defineEventHandler(async (event) => {
  const parsed = parseMuxChannels(getQuery(event).channel as string | string[] | undefined)
  if (parsed.kind === 'error') {
    setResponseStatus(event, parsed.status)
    setResponseHeader(event, 'content-type', 'text/plain; charset=utf-8')
    return parsed.body
  }

  const config = useRuntimeConfig(event)
  setResponseHeaders(event, { ...LIVE_STREAM_HEADERS })
  return sendStream(event, openLiveMux({
    channels: parsed.channels,
    cookie: getRequestHeader(event, 'cookie'),
    apiInternalUrl: String(config.apiInternalUrl ?? ''),
    onClientClose: cb => event.node.res.on('close', cb),
  })).catch(() => undefined)
})
