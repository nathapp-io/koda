<template>
  <div v-if="visible" class="space-y-2">
    <Button
      type="button"
      variant="outline"
      class="w-full"
      data-testid="passkey-sign-in"
      :disabled="passwordPending || busy || preparing"
      @click="onPress"
    >
      {{ t('auth.passkeys.signIn') }}
    </Button>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import {
  cancelPasskeyPrompt,
  isPasskeyCancelled,
  pageOrigin,
  passkeyAutofillSupported,
  passkeysSupported,
  signInPasskey,
} from '~/lib/passkey-browser'
import type { PasskeyOptions } from '~/lib/passkey-browser'

/**
 * account-passkeys US-009/US-010: the passkey button and the autofill prompt of the login page's
 * password step. `login.vue` passes `passwordPending` and listens to `signed-in` and `error`; it calls
 * no method here.
 *
 * Autofill: at most one logical start exists at a time, identified by `generation`. Anything that takes
 * over (button, password submit, unmount) bumps it, so an options request or prompt of an older start
 * that answers late does nothing. The prompt is renewed every 4 minutes (the options live 5).
 */
const props = defineProps<{ passwordPending?: boolean }>()
const emit = defineEmits<{ 'signed-in': []; error: [message: string]; pending: [value: boolean] }>()

const RENEW_MS = 4 * 60 * 1000

const { t } = useI18n()
const { $api } = useApi()
const auth = useAuth()

const visible = ref(false)
const busy = ref(false)
/** An explicit attempt is fetching options or showing its prompt: no session is being issued yet. */
const preparing = ref(false)

let autofillAllowed = false
let disposed = false
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined

function stopAutofill(): void {
  generation++
  preparing.value = false
  if (timer !== undefined) clearTimeout(timer)
  timer = undefined
  cancelPasskeyPrompt()
}

function resumeAutofill(): void {
  if (disposed || !autofillAllowed || busy.value || preparing.value || props.passwordPending) return
  void startAutofill()
}

async function startAutofill(): Promise<void> {
  stopAutofill()
  const mine = generation
  timer = setTimeout(() => {
    if (mine === generation) void startAutofill()
  }, RENEW_MS)
  let started: { challengeId: string; options: PasskeyOptions }
  try {
    started = await $api.post<{ challengeId: string; options: PasskeyOptions }>('/auth/login/passkey/options')
  } catch {
    return // no error for a background request; the next tick tries again
  }
  if (mine !== generation) return
  let credential: unknown
  try {
    credential = await signInPasskey(started.options, true)
  } catch (err: unknown) {
    if (mine !== generation || isPasskeyCancelled(err)) return
    return // a prompt that failed to open stays silent; the next tick tries again
  }
  if (mine !== generation) return
  // Keep this start's identity while the API answers: the button, a submit or unmount bump it.
  if (timer !== undefined) clearTimeout(timer)
  timer = undefined
  // Once a credential is submitted, nothing else may start a login until it settles (busy blocks the
  // button here and, through `pending`, the password form), so a late answer cannot replace a session.
  busy.value = true
  try {
    await auth.signInWithPasskey({ challengeId: started.challengeId, credential })
    busy.value = false
    if (mine !== generation) return
    emit('signed-in')
  } catch {
    busy.value = false
    if (mine !== generation) return
    emit('error', t('auth.passkeys.failed'))
    resumeAutofill()
  }
}

onMounted(async () => {
  try {
    const answer = await $api.get<{ available?: boolean; origin?: string }>('/auth/passkeys/availability')
    visible.value = answer?.available === true && answer.origin === pageOrigin() && passkeysSupported()
  } catch {
    visible.value = false
  }
  if (!visible.value || disposed) return
  try {
    autofillAllowed = await passkeyAutofillSupported()
  } catch {
    autofillAllowed = false
  }
  if (!disposed) resumeAutofill()
})

// Tell the parent who owns the shared issuance lock before useAuth acquires it.
watch(busy, (value) => emit('pending', value), { flush: 'sync' })

watch(
  () => props.passwordPending,
  (pending) => {
    if (pending) stopAutofill()
    else resumeAutofill()
  },
)

onBeforeUnmount(() => {
  disposed = true
  stopAutofill()
})

async function onPress(): Promise<void> {
  if (props.passwordPending || busy.value || preparing.value) return
  stopAutofill()
  preparing.value = true
  const mine = generation
  try {
    const started = await $api.post<{ challengeId: string; options: PasskeyOptions }>('/auth/login/passkey/options')
    if (mine !== generation || disposed) return
    const credential = await signInPasskey(started.options)
    if (mine !== generation || disposed) return
    // Only now does a session get issued: from here the password form must wait (`pending`).
    preparing.value = false
    busy.value = true
    await auth.signInWithPasskey({ challengeId: started.challengeId, credential })
    if (mine !== generation) return
    busy.value = false
    emit('signed-in')
  } catch (err: unknown) {
    if (mine !== generation) return
    busy.value = false
    if (!isPasskeyCancelled(err)) emit('error', t('auth.passkeys.failed'))
    preparing.value = false
    resumeAutofill()
  }
}
</script>
