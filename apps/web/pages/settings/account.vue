<script setup lang="ts">
import { useForm } from 'vee-validate'
import { toTypedSchema } from '@vee-validate/zod'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { isCurrentPasswordWrong, usePasswordActions } from '~/composables/usePasswordActions'
import { passwordRuleChecks } from '~/lib/password-rules'

const { t } = useI18n()
const toast = useAppToast()
const { changePassword } = usePasswordActions()
const { $api } = useApi()
const { user } = useAuth()
useHead({ title: () => `${t('auth.account.pageTitle')} · Koda` })
const profileSchema = toTypedSchema(z.object({
  name: z.string().trim().min(1, t('auth.account.nameRequired')).max(100, t('auth.account.nameTooLong')),
}))
const {
  defineField: defineProfileField,
  errors: profileErrors,
  handleSubmit: handleProfileSubmit,
  isSubmitting: isProfileSubmitting,
} = useForm({
  validationSchema: profileSchema,
  initialValues: { name: user.value?.name ?? '' },
})
const [displayName] = defineProfileField('name')
const profileSaveDisabled = computed(() => isProfileSubmitting.value || (displayName.value ?? '').trim() === (user.value?.name ?? ''))
const onProfileSubmit = handleProfileSubmit(async values => {
  try {
    const response = await $api.patch<{ name: string }>('/auth/me', { name: values.name.trim() })
    if (user.value) user.value = { ...user.value, name: response.name }
    toast.success(t('auth.account.profileUpdated'))
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
})
const passwordRules = [
  { key: 'length', label: 'auth.account.rules.length' },
  { key: 'lower', label: 'auth.account.rules.lower' },
  { key: 'upper', label: 'auth.account.rules.upper' },
  { key: 'digit', label: 'auth.account.rules.digit' },
  { key: 'symbol', label: 'auth.account.rules.symbol' },
] as const
const schema = toTypedSchema(z.object({
  currentPassword: z.string().min(1, t('auth.account.currentRequired')),
  newPassword: z.string().refine(value => Object.values(passwordRuleChecks(value)).every(Boolean), t('auth.account.rulesUnmet')),
  confirmNewPassword: z.string(),
}).refine(values => values.newPassword === values.confirmNewPassword, {
  path: ['confirmNewPassword'], message: t('auth.account.mismatch'),
}))
const { defineField, errors, handleSubmit, resetForm, setFieldError, isSubmitting } = useForm({
  validationSchema: schema,
  initialValues: { currentPassword: '', newPassword: '', confirmNewPassword: '' },
})
const [currentPassword] = defineField('currentPassword')
const [newPassword] = defineField('newPassword')
const currentPasswordRules = computed(() => passwordRuleChecks(newPassword.value ?? ''))
const [confirmNewPassword] = defineField('confirmNewPassword')
/**
 * A successful password change ends every other session server-side (`AuthService.changePassword`
 * revokes them as `password-change`), so the Sessions section below would keep listing devices that
 * are already signed out (B1). The handle it exposes reloads its list in place — no navigation, no
 * page reload.
 */
const sessionsSection = ref<{ reload?: () => Promise<void> } | null>(null)
const onSubmit = handleSubmit(async values => {
  try {
    await changePassword({ currentPassword: values.currentPassword, newPassword: values.newPassword })
    toast.success(t('auth.account.success'))
    resetForm()
    await sessionsSection.value?.reload?.()
  } catch (err: unknown) {
    if (isCurrentPasswordWrong(err)) {
      setFieldError('currentPassword', t('auth.account.currentPasswordWrong'))
    } else {
      toast.error(extractApiError(err))
    }
  }
})
</script>

<template>
  <section class="max-w-3xl space-y-8">
    <h1 class="text-2xl font-semibold">{{ t('auth.account.pageTitle') }}</h1>
    <div class="max-w-md space-y-4">
      <h2 class="text-lg font-semibold">{{ t('auth.account.profileTitle') }}</h2>
      <p class="text-sm text-muted-foreground"><span class="font-medium text-foreground">{{ t('auth.account.email') }}:</span> {{ user?.email ?? '' }}</p>
      <form id="profile-form" class="space-y-4" @submit.prevent="onProfileSubmit">
        <div class="space-y-2">
          <label for="displayName" class="text-sm font-medium">{{ t('auth.account.displayName') }}</label>
          <input id="displayName" :aria-invalid="profileErrors.name ? 'true' : undefined" :aria-describedby="profileErrors.name ? 'displayName-error' : undefined" :value="displayName" type="text" autocomplete="name" maxlength="100" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="displayName = ($event.target as HTMLInputElement).value">
          <p v-if="profileErrors.name" id="displayName-error" class="text-sm text-status-rejected">{{ profileErrors.name }}</p>
        </div>
        <Button type="submit" :disabled="profileSaveDisabled">{{ t('auth.account.saveProfile') }}</Button>
      </form>
    </div>
    <div class="max-w-md space-y-4">
      <h2 class="text-lg font-semibold">{{ t('auth.account.title') }}</h2>
      <form id="password-form" class="space-y-4" @submit.prevent="onSubmit">
      <div class="space-y-2">
        <label for="currentPassword" class="text-sm font-medium">{{ t('auth.account.currentPassword') }}</label>
        <input id="currentPassword" :aria-invalid="errors.currentPassword ? 'true' : undefined" :aria-describedby="errors.currentPassword ? 'currentPassword-error' : undefined" :value="currentPassword" type="password" autocomplete="current-password" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="currentPassword = ($event.target as HTMLInputElement).value">
        <p v-if="errors.currentPassword" id="currentPassword-error" class="text-sm text-status-rejected">{{ errors.currentPassword }}</p>
      </div>
      <div class="space-y-2">
        <label for="newPassword" class="text-sm font-medium">{{ t('auth.account.newPassword') }}</label>
        <input id="newPassword" :aria-invalid="errors.newPassword ? 'true' : undefined" :aria-describedby="errors.newPassword ? 'newPassword-error' : undefined" :value="newPassword" type="password" autocomplete="new-password" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="newPassword = ($event.target as HTMLInputElement).value">
        <p v-if="errors.newPassword" id="newPassword-error" class="text-sm text-status-rejected">{{ errors.newPassword }}</p>
        <div class="space-y-1" :aria-label="t('auth.account.rulesTitle')">
          <p class="text-sm font-medium">{{ t('auth.account.rulesTitle') }}</p>
          <ul class="list-disc space-y-1 pl-5 text-sm">
            <li v-for="rule in passwordRules" :key="rule.key">
              {{ t(rule.label) }} <span>{{ t(currentPasswordRules[rule.key] ? 'auth.account.ruleMet' : 'auth.account.ruleNotMet') }}</span>
            </li>
          </ul>
        </div>
      </div>
      <div class="space-y-2">
        <label for="confirmNewPassword" class="text-sm font-medium">{{ t('auth.account.confirmNewPassword') }}</label>
        <input id="confirmNewPassword" :aria-invalid="errors.confirmNewPassword ? 'true' : undefined" :aria-describedby="errors.confirmNewPassword ? 'confirmNewPassword-error' : undefined" :value="confirmNewPassword" type="password" autocomplete="new-password" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="confirmNewPassword = ($event.target as HTMLInputElement).value">
        <p v-if="errors.confirmNewPassword" id="confirmNewPassword-error" class="text-sm text-status-rejected">{{ errors.confirmNewPassword }}</p>
      </div>
      <Button type="submit" :disabled="isSubmitting">{{ t('auth.account.submit') }}</Button>
      </form>
    </div>
    <AccountTwoFactor />
    <AccountSessions ref="sessionsSection" />
  </section>
</template>
