import * as Vue from 'vue'

/**
 * Nuxt `useState` for one mounted app: one ref per key, shared by every component that mounts
 * in the same test. Pass the result as the `useState` global of a mount.
 */
export function nuxtUseState(): (key: string, init: () => unknown) => Vue.Ref<unknown> {
  const store = new Map<string, Vue.Ref<unknown>>()
  return (key, init) => {
    const existing = store.get(key)
    if (existing) return existing
    const created = Vue.ref(init())
    store.set(key, created)
    return created
  }
}
