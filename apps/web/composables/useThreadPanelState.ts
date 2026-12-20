import { ref, watch } from 'vue'

/** Per-thread panel preference. Storage is optional (SSR/privacy modes may reject access). */
export function useThreadPanelState(threadId: string): { collapsed: ReturnType<typeof ref<boolean>> } {
  const key = `koda.thread.panel.${threadId}`
  let initial = false
  try {
    initial = typeof localStorage !== 'undefined' && localStorage.getItem(key) === 'collapsed'
  } catch {
    initial = false
  }
  const collapsed = ref(initial)
  watch(collapsed, (value) => {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, value ? 'collapsed' : 'expanded')
    } catch {
      // Storage may be unavailable or blocked; the in-memory panel state remains usable.
    }
  })
  return { collapsed }
}
