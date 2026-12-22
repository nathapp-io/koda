<template>
  <div v-if="visible" class="space-y-2">
    <Button
      type="button"
      variant="outline"
      class="w-full"
      data-testid="passkey-sign-in"
      :disabled="passwordPending || busy"
      @click="onPress"
    >
      {{ t('auth.passkeys.signIn') }}
    </Button>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { isPasskeyCancelled, pageOrigin, passkeysSupported, signInPasskey } from '~/lib/passkey-browser'
import type { PasskeyOptions } from '~/lib/passkey-browser'

/**
 * account-passkeys US-009: the passkey button of the login page's password step.
 * `login.vue` passes `passwordPending` and listens to `signed-in` and `error`; it calls no method here.
 */
defineProps<{ passwordPending?: boolean }>()
const emit = defineEmits<{ 'signed-in': []; error: [message: string] }>()

const { t } = useI18n()
const { $api } = useApi()
const auth = useAuth()

const visible = ref(false)
const busy = ref(false)

onMounted(async () => {
  try {
    const answer = await $api.get<{ available?: boolean; origin?: string }>('/auth/passkeys/availability')
    visible.value = answer?.available === true && answer.origin === pageOrigin() && passkeysSupported()
  } catch {
    visible.value = false
  }
})

async function onPress(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    const started = await $api.post<{ challengeId: string; options: PasskeyOptions }>('/auth/login/passkey/options')
    const credential = await signInPasskey(started.options)
    await auth.signInWithPasskey({ challengeId: started.challengeId, credential })
    emit('signed-in')
  } catch (err: unknown) {
    if (isPasskeyCancelled(err)) return
    emit('error', t('auth.passkeys.failed'))
  } finally {
    busy.value = false
  }
}
</script>
