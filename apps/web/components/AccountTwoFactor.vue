<script setup lang="ts">
import { toTypedSchema } from '@vee-validate/zod'
import { useForm } from 'vee-validate'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'

interface TwoFactorStatus { enabled: boolean; available: boolean; recoveryCodesRemaining: number }
interface SetupResponse { secret: string; otpauthUrl: string; qrCodeDataUrl: string }
const { t } = useI18n()
const { $api } = useApi()
const toast = useAppToast()
const status = ref<TwoFactorStatus | null>(null)
const loadFailed = ref(false)
const setupData = ref<SetupResponse | null>(null)
const recoveryCodes = ref<string[] | null>(null)
const setupRequested = ref(false)
const statusGeneration = ref(0)
const passwordSchema = toTypedSchema(z.object({ password: z.string().min(1, t('auth.twoFactor.passwordRequired')) }))
const { defineField, errors, handleSubmit, resetForm, isSubmitting } = useForm({ validationSchema: passwordSchema, initialValues: { password: '' } })
const [password] = defineField('password')

async function loadStatus(): Promise<void> {
  const generation = ++statusGeneration.value
  loadFailed.value = false
  try {
    const result = await $api.get<TwoFactorStatus>('/auth/2fa')
    if (generation === statusGeneration.value) status.value = result
  } catch {
    if (generation === statusGeneration.value) loadFailed.value = true
  }
}
function beginSetup(): void {
  setupRequested.value = true
  setupData.value = null
  recoveryCodes.value = null
  resetForm()
}
const submitPassword = handleSubmit(async values => {
  try {
    setupData.value = await $api.post<SetupResponse>('/auth/2fa/setup', { password: values.password })
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
})
async function submitCode(rawCode: string): Promise<void> {
  try {
    const result = await $api.post<{ recoveryCodes: string[] }>('/auth/2fa/enable', { '2fa': rawCode })
    recoveryCodes.value = result.recoveryCodes
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}
function finishRecovery(): void {
  recoveryCodes.value = null
  setupData.value = null
  setupRequested.value = false
  resetForm()
  void loadStatus()
}
onMounted(() => { void loadStatus() })
</script>

<template>
  <section class="max-w-md space-y-4">
    <h2 class="text-lg font-semibold">{{ t('auth.twoFactor.title') }}</h2>
    <div v-if="loadFailed" role="alert" class="space-y-2 text-sm text-status-rejected">
      <p>{{ t('auth.twoFactor.loadFailed') }}</p>
      <Button type="button" @click="loadStatus">{{ t('common.retry') }}</Button>
    </div>
    <template v-else-if="status">
      <p v-if="!status.available">{{ t('auth.twoFactor.unavailable') }}</p>
      <template v-else-if="status.enabled">
        <p>{{ t('auth.twoFactor.statusOn') }}</p>
        <p>{{ t('auth.twoFactor.codesRemaining', { count: status.recoveryCodesRemaining }) }}</p>
      </template>
      <template v-else-if="recoveryCodes">
        <RecoveryCodesPanel :codes="recoveryCodes" @done="finishRecovery" />
      </template>
      <template v-else-if="setupData">
        <TwoFactorSetupPanel :setup="setupData" @submit-code="submitCode" />
      </template>
      <template v-else>
        <p>{{ t('auth.twoFactor.statusOff') }}</p>
        <Button v-if="!setupRequested" data-testid="account-2fa-setup" type="button" @click="beginSetup">{{ t('auth.twoFactor.setup') }}</Button>
        <form v-if="setupRequested" data-testid="account-2fa-password-form" class="space-y-4" @submit.prevent="submitPassword">
          <label for="account-2fa-password">{{ t('auth.twoFactor.password') }}</label>
          <input id="account-2fa-password" :value="password" type="password" @input="password = ($event.target as HTMLInputElement).value" autocomplete="current-password" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm">
          <p v-if="errors.password" class="text-sm text-status-rejected">{{ errors.password }}</p>
          <Button type="submit" :disabled="isSubmitting">{{ t('auth.twoFactor.continue') }}</Button>
        </form>
      </template>
    </template>
  </section>
</template>
