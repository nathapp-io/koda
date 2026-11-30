// Keep these rules aligned with the module-private rules in server/utils/live-proxy.ts.
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/
const THREAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export const LIVE_MUX_PATH = '/api/live'
export const MAX_MUX_CHANNELS = 6
export const MUX_OPEN = '@open'
export const MUX_CLOSED = '@closed'

export function muxUrl(channels: readonly string[]): string {
  const params = new URLSearchParams()
  for (const channel of [...new Set(channels)].sort()) params.append('channel', channel)
  const query = params.toString()
  return query ? `${LIVE_MUX_PATH}?${query}` : LIVE_MUX_PATH
}

export function muxEventName(channel: string, type: string): string {
  return `${channel}/${type}`
}

export type MuxChannelsResult =
  | { kind: 'ok'; channels: string[] }
  | { kind: 'error'; status: 400; body: string }

export function parseMuxChannels(query: string | string[] | undefined): MuxChannelsResult {
  if (query === undefined || (Array.isArray(query) && query.length === 0)) {
    return { kind: 'error', status: 400, body: 'no live channel' }
  }

  const channels = typeof query === 'string' ? [query] : query
  if (channels.some((channel) => upstreamPathForChannel(channel) === null)) {
    return { kind: 'error', status: 400, body: 'invalid live channel' }
  }

  const uniqueChannels = [...new Set(channels)].sort()
  if (uniqueChannels.length > MAX_MUX_CHANNELS) {
    return { kind: 'error', status: 400, body: 'too many live channels' }
  }

  return { kind: 'ok', channels: uniqueChannels }
}

/** Convert one of the existing browser live URLs to its mux channel. */
export function muxChannelForUrl(url: string): string | null {
  if (url === '/api/me/events') return 'me'

  const projectThread = /^\/api\/projects\/([^/]+)\/threads\/([^/]+)\/events$/.exec(url)
  if (projectThread) {
    const [, slug, threadId] = projectThread
    if (SLUG_PATTERN.test(slug) && THREAD_ID_PATTERN.test(threadId)) return `thread:${slug}:${threadId}`
    return null
  }

  const workspaceThread = /^\/api\/threads\/([^/]+)\/events$/.exec(url)
  if (workspaceThread) {
    const [, threadId] = workspaceThread
    return THREAD_ID_PATTERN.test(threadId) ? `workspace-thread:${threadId}` : null
  }

  const project = /^\/api\/projects\/([^/]+)\/events$/.exec(url)
  if (project) {
    const [, slug] = project
    return SLUG_PATTERN.test(slug) ? `project:${slug}` : null
  }

  return null
}

/** Convert a known mux channel to its whitelisted API upstream path. */
export function upstreamPathForChannel(channel: string): string | null {
  if (channel === 'me') return '/me/events'

  const thread = /^thread:([^:]+):([^:]+)$/.exec(channel)
  if (thread) {
    const [, slug, threadId] = thread
    return SLUG_PATTERN.test(slug) && THREAD_ID_PATTERN.test(threadId)
      ? `/projects/${slug}/threads/${threadId}/events`
      : null
  }

  const workspaceThread = /^workspace-thread:([^:]+)$/.exec(channel)
  if (workspaceThread) {
    const [, threadId] = workspaceThread
    return THREAD_ID_PATTERN.test(threadId) ? `/threads/${threadId}/events` : null
  }

  const project = /^project:([^:]+)$/.exec(channel)
  if (project) {
    const [, slug] = project
    return SLUG_PATTERN.test(slug) ? `/projects/${slug}/events` : null
  }

  return null
}
