<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { cancelPasskeyPrompt, isPasskeyCancelled, pageOrigin, passkeysSupported, signInPasskey } from '~/lib/passkey-browser'
import type { PasskeyOptions } from '~/lib/passkey-browser'

/**
 * Asks the signed-in person for one proof of identity before a sensitive change: the web side of the API's
 * `@RequiresIdentityProof()`. It offers what this account has (a passkey, a two-factor or recovery code) and
 * always the password.
 *
 * Mount it with `v-if` while it is open, so nothing typed here outlives it. On `confirm`, send the proof in
 * the same request as the change: `$api.patch(path, { ...change, ...proof })`. Keep it open and pass the
 * reason as `error` when the API refuses the proof. `closeAutoFocus` is the dialog's own: `preventDefault` it
 * to place the focus yourself.
 */
type Method = 'passkey' | 'code' | 'recovery' | 'password'

const props = defineProps<{ title: string; body: string; confirmLabel: string; saving: boolean; error: string }>()
const emit = defineEmits<{ close: []; confirm: [proof: Record<string, unknown>]; closeAutoFocus: [event: Event] }>()

const { t } = useI18n()
const { $api } = useApi()

const methods = ref<Method[]>([])
const method = ref<Method>('password')
const value = ref('')
const prompting = ref(false)
const localError = ref('')
/** The parent's `error` belongs to the last proof sent; it goes away when another one is being given. */
const errorDismissed = ref(false)
let disposed = false

/** A failed read only leaves that method out: the password always works. */
async function has(read: () => Promise<boolean>): Promise<boolean> {
  try {
    return await read()
  } catch {
    return false
  }
}

onMounted(async () => {
  const [passkey, twoFactor] = await Promise.all([
    has(async () => {
      if (!passkeysSupported()) return false
      const [list, server] = await Promise.all([
        $api.get<unknown[]>('/auth/passkeys'),
        $api.get<{ available?: boolean; origin?: string | null }>('/auth/passkeys/availability'),
      ])
      return list.length > 0 && server.available === true && server.origin === pageOrigin()
    }),
    has(async () => (await $api.get<{ enabled?: boolean }>('/auth/2fa')).enabled === true),
  ])
  methods.value = [...(passkey ? ['passkey' as const] : []), ...(twoFactor ? ['code' as const, 'recovery' as const] : []), 'password']
  method.value = methods.value[0]
})

onBeforeUnmount(() => {
  disposed = true
  if (prompting.value) cancelPasskeyPrompt()
})

// The pressed button was disabled while saving, which drops the focus: a refusal gives it back to the field.
const field = ref<HTMLInputElement | null>(null)
watch(() => props.error, async (error) => {
  if (!error) return
  await nextTick()
  field.value?.focus()
})

function choose(next: Method): void {
  method.value = next
  value.value = ''
  localError.value = ''
  errorDismissed.value = true
}

function send(proof: Record<string, unknown>): void {
  errorDismissed.value = false
  emit('confirm', proof)
}

async function submit(): Promise<void> {
  if (props.saving || prompting.value || methods.value.length === 0) return
  localError.value = ''
  errorDismissed.value = true
  if (method.value === 'passkey') return submitPasskey()
  const typed = method.value === 'password' ? value.value : value.value.trim()
  if (typed === '') {
    localError.value = t('identityProof.required')
    return
  }
  const name = { code: '2fa', recovery: 'recoveryCode', password: 'password' }[method.value]
  value.value = ''
  send({ [name]: typed })
}

async function submitPasskey(): Promise<void> {
  prompting.value = true
  try {
    const started = await $api.post<{ challengeId: string; options: PasskeyOptions }>('/auth/passkeys/step-up/options')
    if (disposed) return
    const credential = await signInPasskey(started.options)
    if (!disposed) send({ passkey: { challengeId: started.challengeId, credential } })
  } catch (err: unknown) {
    if (!isPasskeyCancelled(err)) localError.value = extractApiError(err)
  } finally {
    prompting.value = false
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="(open: boolean) => { if (!open && !saving) emit('close') }">
    <DialogContent data-testid="identity-proof-dialog" @close-auto-focus="(event: Event) => emit('closeAutoFocus', event)">
      <DialogHeader>
        <DialogTitle>{{ title }}</DialogTitle>
      </DialogHeader>
      <DialogDescription>{{ body }}</DialogDescription>
      <LoadingState v-if="methods.length === 0" />
      <form v-else class="space-y-4" data-testid="identity-proof-form" @submit.prevent="submit">
        <fieldset class="space-y-2">
          <legend class="mb-2 text-sm font-medium">{{ t('identityProof.title') }}</legend>
          <label v-for="option in methods" :key="option" class="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="identity-proof"
              :value="option"
              :checked="method === option"
              :disabled="saving || prompting"
              :data-testid="`identity-proof-${option}`"
              @change="choose(option)"
            >
            {{ t(`identityProof.methods.${option}`) }}
          </label>
        </fieldset>
        <input
          v-if="method !== 'passkey'"
          ref="field"
          :key="method"
          :value="value"
          :type="method === 'password' ? 'password' : 'text'"
          :inputmode="method === 'code' ? 'numeric' : undefined"
          :autocomplete="method === 'password' ? 'current-password' : method === 'code' ? 'one-time-code' : 'off'"
          :aria-label="t(`identityProof.methods.${method}`)"
          :readonly="saving"
          data-testid="identity-proof-value"
          class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          @input="value = ($event.target as HTMLInputElement).value"
        >
        <p v-if="localError || (error && !errorDismissed)" role="alert" class="text-sm text-status-rejected" data-testid="identity-proof-error">{{ localError || error }}</p>
        <DialogFooter>
          <Button type="button" variant="outline" :disabled="saving" data-testid="identity-proof-cancel" @click="emit('close')">{{ t('common.cancel') }}</Button>
          <Button type="submit" variant="destructive" :disabled="saving || prompting" data-testid="identity-proof-confirm">{{ confirmLabel }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
