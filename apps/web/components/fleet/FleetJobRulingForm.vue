<script setup lang="ts">
import { watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'

const props = defineProps<{
  itemId: string
  submit: (text: string) => Promise<void>
  /** web-ux-p2-fixes US-007: a reason this item already holds (a draft kept across a background reload). */
  initialReason?: string
  /** The item is applied: the typed text stays readable as copyable text and submitting is disabled. */
  settled?: boolean
}>()
const emit = defineEmits<{
  (event: 'update:reason', value: string): void
}>()
const { t } = useI18n()
const keywords = ['waive', 'confirm', 'override', 'verify', 'fixed'] as const
// Only form usability validation here; the API is the full ruling grammar authority.
const schema = toTypedSchema(z.object({
  keyword: z.enum(keywords),
  reason: z.string().trim(),
}).superRefine((value, ctx) => {
  const prefixLength = value.keyword.length + (value.keyword === 'fixed' ? 1 : value.reason ? 2 : 0)
  if (prefixLength + value.reason.length > 2000) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: t('fleet.rulings.validation.tooLong') })
  }
  if (['waive', 'confirm', 'override', 'fixed'].includes(value.keyword) && !value.reason) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: t('fleet.rulings.validation.evidence') })
  }
}))
const { defineField, errors, handleSubmit, isSubmitting } = useForm({
  validationSchema: schema,
  initialValues: { keyword: 'waive' as typeof keywords[number], reason: props.initialReason ?? '' },
})
const [keyword, keywordAttrs] = defineField('keyword')
const [reason, reasonAttrs] = defineField('reason')
// The page keeps the draft per job and item: every edit is reported up so a reload cannot lose it.
watch(reason, (value) => { emit('update:reason', value ?? '') }, { flush: 'sync' })
const onSubmit = handleSubmit(async (values) => {
  if (props.settled) return
  const text = values.keyword === 'fixed'
    ? `fixed ${values.reason}`
    : `${values.keyword}${values.reason ? `: ${values.reason}` : ''}`
  await props.submit(text)
})
</script>

<template>
  <form class="space-y-2" :data-testid="`ruling-form-${itemId}`" @submit="onSubmit">
    <template v-if="props.settled">
      <!-- US-007: the item was applied while a draft was typed; keep it readable and offer no submit. -->
      <p class="whitespace-pre-wrap break-words" data-testid="ruling-settled-reason">{{ reason }}</p>
      <Button type="submit" :disabled="true">{{ t('fleet.rulings.submit') }}</Button>
    </template>
    <template v-else>
      <Label :for="`ruling-keyword-${itemId}`">{{ t('fleet.rulings.keyword') }}</Label>
      <Select v-model="keyword" v-bind="keywordAttrs" :disabled="isSubmitting" :data-testid="`ruling-keyword-${itemId}`">
        <SelectTrigger :id="`ruling-keyword-${itemId}`"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem v-for="word in keywords" :key="word" :value="word">{{ word }}</SelectItem>
        </SelectContent>
      </Select>
      <Label :for="`ruling-reason-${itemId}`">{{ t('fleet.rulings.reason') }}</Label>
      <Input :id="`ruling-reason-${itemId}`" v-model="reason" v-bind="reasonAttrs" :disabled="isSubmitting" :aria-invalid="!!errors.reason" :aria-describedby="`ruling-error-${itemId}`" :data-testid="`ruling-reason-${itemId}`" />
      <p class="text-xs text-muted-foreground">{{ t('fleet.rulings.hint') }}</p>
      <p v-if="errors.reason" :id="`ruling-error-${itemId}`" class="text-sm text-status-rejected" role="alert">{{ errors.reason }}</p>
      <Button type="submit" :disabled="isSubmitting">{{ t('fleet.rulings.submit') }}</Button>
    </template>
  </form>
</template>
