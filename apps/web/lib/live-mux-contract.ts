// Keep these rules aligned with the module-private rules in server/utils/live-proxy.ts.
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/
const THREAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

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
