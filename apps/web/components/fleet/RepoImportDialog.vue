<script setup lang="ts">
import { useForm } from 'vee-validate'
import { toTypedSchema } from '@vee-validate/zod'
import * as z from 'zod'
import type { RepoImport } from '~/lib/fleet-types'

const props = defineProps<{
  open: boolean
  record: RepoImport | null
  repoLabel: string
}>()
const emit = defineEmits<{
  (event: 'update:open', open: boolean): void
  (event: 'submit', body: { pollingIntervalMs: number; allowedAuthors: string[] }): void
}>()
const { t } = useI18n()
const MINUTES = 60_000
const schema = toTypedSchema(z.object({
  interval: z.preprocess((value) => value === '' || value == null ? undefined : Number(value),
    z.number({ invalid_type_error: t('vcs.repoImport.intervalRequired') })
      .int(t('vcs.repoImport.intervalInteger'))
      .min(1, t('vcs.repoImport.intervalMin'))
      .max(1440, t('vcs.repoImport.intervalMax'))),
  authors: z.string().superRefine((value, context) => {
    const authors = value.split(',').map(author => author.trim()).filter(Boolean)
    if (authors.length > 100) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: t('vcs.repoImport.tooManyAuthors') })
    }
    if (authors.some(author => author.length > 100)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: t('vcs.repoImport.authorTooLong') })
    }
  }),
}))
const { handleSubmit, setValues, values, setFieldValue, errors } = useForm({
  validationSchema: schema,
  initialValues: { interval: 10, authors: '' },
})
watch(() => [props.open, props.record] as const, ([open, record]) => {
  if (!open) return
  setValues({
    interval: record ? record.pollingIntervalMs / MINUTES : 10,
    authors: record?.allowedAuthors.join(', ') ?? '',
  })
}, { immediate: true })
function updateInterval(value: unknown): void {
  setFieldValue('interval', value === '' || value == null ? undefined : Number(value))
}
function updateAuthors(value: unknown): void {
  setFieldValue('authors', String(value ?? ''))
}
const submit = handleSubmit((form) => {
  emit('submit', {
    pollingIntervalMs: Math.round(form.interval * MINUTES),
    allowedAuthors: form.authors.split(',').map(author => author.trim()).filter(Boolean),
  })
})
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent>
      <DialogHeader><DialogTitle>{{ t('vcs.repoImport.settingsTitle', { repo: repoLabel }) }}</DialogTitle></DialogHeader>
      <form class="space-y-4" @submit.prevent="submit">
        <FormField name="interval">
          <FormItem>
            <FormLabel>{{ t('vcs.repoImport.interval') }}</FormLabel>
            <Input
              type="number"
              min="1"
              max="1440"
              :model-value="values.interval as number | undefined"
              @update:model-value="updateInterval($event)"
            />
            <FormMessage>{{ errors.interval }}</FormMessage>
          </FormItem>
        </FormField>
        <FormField name="authors">
          <FormItem>
            <FormLabel>{{ t('vcs.repoImport.authors') }}</FormLabel>
            <Input :model-value="values.authors" @update:model-value="updateAuthors($event)" />
            <FormMessage>{{ errors.authors }}</FormMessage>
          </FormItem>
        </FormField>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" @click="emit('update:open', false)">{{ t('common.cancel') }}</Button>
          <Button type="submit">{{ t('common.save') }}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
</template>
