<script setup lang="ts">
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { useForm } from 'vee-validate'
import * as z from 'zod'

interface SetupData { secret: string; otpauthUrl: string; qrCodeDataUrl: string }
const props = defineProps<{ setup: SetupData }>()
const emit = defineEmits<{ 'submit-code': [code: string] }>()
const { t } = useI18n()
const schema = toTypedSchema(z.object({ code: z.string().regex(/^\d{6}$/, t('auth.twoFactor.codeInvalid')) }))
const { defineField, errors, handleSubmit, isSubmitting } = useForm({ validationSchema: schema, initialValues: { code: '' } })
const [code] = defineField('code')
const submit = handleSubmit(values => emit('submit-code', values.code))
</script>

<template>
  <div class="space-y-4">
    <img :src="props.setup.qrCodeDataUrl" :alt="t('auth.twoFactor.qrAlt')" class="h-48 w-48">
    <p>{{ t('auth.twoFactor.secret') }} <code>{{ props.setup.secret }}</code></p>
    <form data-testid="account-2fa-code-form" class="space-y-4" @submit.prevent="submit">
      <label for="account-2fa-code">{{ t('auth.twoFactor.code') }}</label>
      <input id="account-2fa-code" :value="code" @input="code = ($event.target as HTMLInputElement).value" inputmode="numeric" autocomplete="one-time-code" maxlength="6" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm">
      <p v-if="errors.code" class="text-sm text-status-rejected">{{ errors.code }}</p>
      <Button type="submit" :disabled="isSubmitting">{{ t('auth.twoFactor.verify') }}</Button>
    </form>
  </div>
</template>
