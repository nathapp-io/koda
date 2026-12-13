export interface ThreadPin {
  to: string
  title: string
  project: string | null
}

/** Per-tab shortcuts. Never persist private titles in browser storage or carry them across sign-ins. */
export function useThreadPins() {
  const { user } = useAuth()
  const state = useState<{ userId: string | null; items: ThreadPin[] }>('thread-pins', () => ({ userId: null, items: [] }))
  const pins = computed(() => user.value?.id && state.value.userId === user.value.id ? state.value.items : [])

  function toggle(pin: Pick<ThreadPin, 'to' | 'title'>) {
    if (!user.value?.id) return
    // ThreadListTable emits /threads/:id or /:slug/threads/:id. Only the former is private.
    const match = /^\/(?:([^/]+)\/)?threads\/[^/]+$/.exec(pin.to)
    if (!match) return
    const project = match[1] ? decodeURIComponent(match[1]) : null
    const next = pins.value.some(item => item.to === pin.to)
      ? pins.value.filter(item => item.to !== pin.to)
      : [{ ...pin, project }, ...pins.value]
    state.value = { userId: user.value.id, items: next }
  }

  function revoke(projects: Set<string>) {
    if (projects.size) state.value.items = pins.value.filter(pin => pin.project === null || !projects.has(pin.project))
  }

  function clear() {
    state.value = { userId: null, items: [] }
  }

  return { pins, toggle, revoke, clear }
}
