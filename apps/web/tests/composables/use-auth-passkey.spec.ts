import { afterEach, describe, test, expect, jest } from '@jest/globals'
import { ref } from 'vue'
import { loadSourceModule, webFile } from '../helpers/mount-sfc'

const originalFetch = Object.getOwnPropertyDescriptor(globalThis, '$fetch')
afterEach(() => {
  if (originalFetch) Object.defineProperty(globalThis, '$fetch', originalFetch)
  else Reflect.deleteProperty(globalThis, '$fetch')
})

describe('useAuth().signInWithPasskey', () => {
  test('AC-5: sets user to the user the BFF route returned', async () => {
    const states = new Map<string, { value: unknown }>()
    const state = ref<unknown>(null)
    states.set('koda_user', state)
    const $fetch = jest.fn(async () => ({ user: { id: 'u1', email: 'a@b.test' } }))
    ;(globalThis as Record<string, unknown>).$fetch = $fetch
    const mod = loadSourceModule(webFile('composables', 'useAuth.ts'), {
      useState: (key: string) => states.get(key) ?? ref(false),
      computed: (fn: () => unknown) => ({ get value() { return fn() } }),
    })
    const auth = (mod.useAuth as () => { signInWithPasskey: (i: unknown) => Promise<void> })()
    await auth.signInWithPasskey({ challengeId: 'c', credential: { id: 'x' } })
    expect($fetch).toHaveBeenCalledWith('/api/auth/login/passkey', { method: 'POST', body: { challengeId: 'c', credential: { id: 'x' } } })
    expect(state.value).toEqual({ id: 'u1', email: 'a@b.test' })
  })
})
