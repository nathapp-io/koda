export interface ThreadPin {
  to: string
  title: string
}

/** Per-tab shortcuts. Never persist private titles in browser storage or carry them across sign-ins. */
export function useThreadPins() {
  const { user } = useAuth()
  const state = useState<{ userId: string | null; items: ThreadPin[] }>('thread-pins', () => ({ userId: null, items: [] }))
  const pins = computed(() => user.value?.id && state.value.userId === user.value.id ? state.value.items : [])

  function toggle(pin: ThreadPin) {
    if (!user.value?.id) return
    const next = pins.value.some(item => item.to === pin.to)
      ? pins.value.filter(item => item.to !== pin.to)
      : [pin, ...pins.value]
    state.value = { userId: user.value.id, items: next }
  }

  function clear() {
    state.value = { userId: null, items: [] }
  }

  return { pins, toggle, clear }
}
