import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'

/** Tailwind's `sm` starts at 640px; below it is a phone. */
export const PHONE_QUERY = '(max-width: 639.98px)'

/**
 * Whether the window is as narrow as a phone, for a control that has to be in another place there, not only look
 * different. False until mounted, so the server and the first client render agree.
 */
export function usePhone(): Ref<boolean> {
  const phone = ref(false)
  let stop: () => void = () => undefined
  onMounted(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(PHONE_QUERY)
    const onChange = (event: { matches: boolean }): void => { phone.value = event.matches }
    phone.value = query.matches
    query.addEventListener('change', onChange)
    stop = () => query.removeEventListener('change', onChange)
  })
  onBeforeUnmount(() => stop())
  return phone
}
