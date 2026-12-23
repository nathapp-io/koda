<script setup lang="ts">
import { toTypedSchema } from '~/lib/zod-vee-adapter'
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
const action = ref<'disable' | 'regenerate' | null>(null)
const recoveryMode = ref(false)
const statusGeneration = ref(0)
const passwordSchema = toTypedSchema(z.object({ password: z.string().min(1, t('auth.twoFactor.passwordRequired')) }))
const { defineField, errors, handleSubmit, resetForm, isSubmitting } = useForm({ validationSchema: passwordSchema, initialValues: { password: '' } })
const [password] = defineField('password')
const actionSchema = toTypedSchema(z.object({ password: z.string().min(1, t('auth.twoFactor.passwordRequired')), factor: z.string().min(1, t('auth.twoFactor.codeRequired')) }))
const { defineField: defineActionField, errors: actionErrors, handleSubmit: handleActionSubmit, resetForm: resetActionForm, isSubmitting: actionSubmitting } = useForm({ validationSchema: actionSchema, initialValues: { password: '', factor: '' } })
const [actionPassword] = defineActionField('password')
const [factor] = defineActionField('factor')
const confirmDialog = useConfirm()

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
  action.value = null
  setupData.value = null
  recoveryCodes.value = null
  resetForm()
}
function beginAction(next: 'disable' | 'regenerate'): void {
  action.value = next
  recoveryMode.value = false
  recoveryCodes.value = null
  resetActionForm()
}
const submitAction = handleActionSubmit(async values => {
  if (!action.value) return
  const body = recoveryMode.value
    ? { password: values.password, recoveryCode: values.factor }
    : { password: values.password, '2fa': values.factor }
  if (action.value === 'disable') {
    const confirmed = await confirmDialog.confirm({ title: t('auth.twoFactor.disableTitle'), destructive: true })
    if (!confirmed) return
  }
  try {
    if (action.value === 'disable') {
      await $api.post('/auth/2fa/disable', body)
      toast.success(t('auth.twoFactor.disabled'))
      action.value = null
      resetActionForm()
      await loadStatus()
    } else {
      const result = await $api.post<{ recoveryCodes: string[] }>('/auth/2fa/recovery-codes', body)
      recoveryCodes.value = result.recoveryCodes
      action.value = null
    }
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
})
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
// A passkey proof may spend a recovery code while this panel stays mounted. Never
// interrupt setup or one-time codes: finishing either already reloads the status.
function refreshStatus(): void {
  if (!setupRequested.value && !recoveryCodes.value) void loadStatus()
}
defineExpose({ refreshStatus })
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
      <template v-else-if="recoveryCodes">
        <RecoveryCodesPanel :codes="recoveryCodes" @done="finishRecovery" />
      </template>
      <template v-else-if="status.enabled">
        <p>{{ t('auth.twoFactor.statusOn') }}</p>
        <p>{{ t('auth.twoFactor.codesRemaining', { count: status.recoveryCodesRemaining }) }}</p>
        <div v-if="!action" class="flex gap-2">
          <Button data-testid="account-2fa-regenerate" type="button" @click="beginAction('regenerate')">{{ t('auth.twoFactor.regenerate') }}</Button>
          <Button data-testid="account-2fa-disable" type="button" @click="beginAction('disable')">{{ t('auth.twoFactor.disable') }}</Button>
        </div>
        <form v-if="action" :data-testid="`account-2fa-${action}-form`" class="space-y-4" @submit.prevent="submitAction">
          <label for="account-2fa-action-password">{{ t('auth.twoFactor.password') }}</label>
          <input id="account-2fa-action-password" :value="actionPassword" type="password" autocomplete="current-password" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="actionPassword = ($event.target as HTMLInputElement).value">
          <p v-if="actionErrors.password" class="text-sm text-status-rejected">{{ actionErrors.password }}</p>
          <label class="flex items-center gap-2">
            <input data-testid="account-2fa-recovery-toggle" type="checkbox" :checked="recoveryMode" @change="recoveryMode = ($event.target as HTMLInputElement).checked; factor = ''">
            {{ recoveryMode ? t('auth.twoFactor.useCode') : t('auth.twoFactor.useRecovery') }}
          </label>
          <label :for="recoveryMode ? 'account-2fa-action-recovery' : 'account-2fa-action-code'">{{ recoveryMode ? t('auth.twoFactor.recoveryCode') : t('auth.twoFactor.code') }}</label>
          <input :id="recoveryMode ? 'account-2fa-action-recovery' : 'account-2fa-action-code'" :value="factor" :inputmode="recoveryMode ? undefined : 'numeric'" :autocomplete="recoveryMode ? 'off' : 'one-time-code'" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="factor = ($event.target as HTMLInputElement).value">
          <p v-if="actionErrors.factor" class="text-sm text-status-rejected">{{ actionErrors.factor }}</p>
          <Button type="submit" :disabled="actionSubmitting">{{ action === 'disable' ? t('auth.twoFactor.disable') : t('auth.twoFactor.regenerate') }}</Button>
        </form>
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
