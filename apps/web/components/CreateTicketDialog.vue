<template>
  <Dialog :open="open" @update:open="$emit('update:open', $event)">
    <DialogContent class="sm:max-w-[500px]">
      <DialogHeader>
        <DialogTitle>{{ t('tickets.form.title') }}</DialogTitle>
      </DialogHeader>

      <form @submit="onSubmit" class="space-y-4">
        <FormField name="title" v-slot="{ componentField }">
          <FormItem>
            <FormLabel for="create-ticket-title">{{ t('tickets.form.titleLabel') }}</FormLabel>
            <FormControl>
              <Input id="create-ticket-title" :placeholder="t('tickets.form.titlePlaceholder')" v-bind="componentField" />
            </FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <FormField name="type" v-slot="{ componentField }">
          <FormItem>
            <FormLabel for="create-ticket-type">{{ t('tickets.form.type') }}</FormLabel>
            <FormControl>
              <FleetNativeSelect
                v-bind="componentField"
                id="create-ticket-type"
                :options="typeOptions"
                :placeholder="t('tickets.form.typePlaceholder')"
                testid="create-ticket-type"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <FormField name="priority" v-slot="{ componentField }">
          <FormItem>
            <FormLabel for="create-ticket-priority">{{ t('tickets.form.priority') }}</FormLabel>
            <FormControl>
              <FleetNativeSelect
                v-bind="componentField"
                id="create-ticket-priority"
                :options="priorityOptions"
                :placeholder="t('tickets.form.priorityPlaceholder')"
                testid="create-ticket-priority"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <FormField name="description" v-slot="{ componentField }">
          <FormItem>
            <FormLabel for="create-ticket-description">{{ t('tickets.form.description') }}</FormLabel>
            <FormControl>
              <MarkdownEditor id="create-ticket-description" v-bind="componentField" :mention-slug="props.projectSlug" />
            </FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <div v-if="heldCreate" role="status" class="rounded-md border border-border p-3 text-sm">
          {{ t('tickets.toast.createPendingApproval', { id: heldCreate.requestId }) }}
          <NuxtLink :to="inboxHref(props.projectSlug, heldCreate.requestId)" class="text-link underline">{{ t('approvals.inbox.title') }}</NuxtLink>
        </div>

        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" @click="$emit('update:open', false)">
            {{ t('common.cancel') }}
          </Button>
          <Button type="submit" :disabled="isSubmitting || isCreateHeld">
            {{ isSubmitting ? t('tickets.form.creating') : t('tickets.form.create') }}
          </Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { useForm } from 'vee-validate'
import { toTypedSchema } from '@vee-validate/zod'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import MarkdownEditor from '~/components/MarkdownEditor.vue'
import { apiPath } from '~/lib/api-path'
import { inboxHref, pendingApproval } from '~/lib/approval-requests'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'

const props = defineProps<{
  open: boolean
  projectSlug: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'created'): void
}>()

const { t } = useI18n()
const toast = useAppToast()

const typeOptions = computed(() => [
  { value: 'BUG', label: t('tickets.type.BUG') },
  { value: 'ENHANCEMENT', label: t('tickets.type.ENHANCEMENT') },
  { value: 'TASK', label: t('tickets.type.TASK') },
  { value: 'QUESTION', label: t('tickets.type.QUESTION') },
])

const priorityOptions = computed(() => [
  { value: 'LOW', label: t('tickets.priority.LOW') },
  { value: 'MEDIUM', label: t('tickets.priority.MEDIUM') },
  { value: 'HIGH', label: t('tickets.priority.HIGH') },
  { value: 'CRITICAL', label: t('tickets.priority.CRITICAL') },
])

const formSchema = toTypedSchema(
  z.object({
    title: z.string().min(3, t('tickets.validation.titleMin')),
    type: z.enum(['BUG', 'ENHANCEMENT', 'TASK', 'QUESTION'], {
      errorMap: () => ({ message: t('tickets.validation.typeRequired') }),
    }),
    priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).default('MEDIUM'),
    description: z.string().optional(),
  })
)

const { handleSubmit, isSubmitting, resetForm, values } = useForm({
  validationSchema: formSchema,
  initialValues: {
    title: '',
    type: undefined,
    priority: 'MEDIUM',
    description: '',
  },
})

const { $api } = useApi()
const heldRequests = useHeldRequests()
const createHoldKey = computed(() => `ticket.create:${props.projectSlug}`)
const heldCreate = ref(heldRequests.held(createHoldKey.value))
const isCreateHeld = computed(() => heldCreate.value !== null && heldCreate.value.fingerprint === requestFingerprint(values))

const onSubmit = handleSubmit(async (formValues) => {
  if (heldRequests.isHeld(createHoldKey.value, requestFingerprint(formValues))) return
  try {
    const answer = await $api.post<unknown>(apiPath`/projects/${props.projectSlug}/tickets`, formValues as Record<string, unknown>)
    // US-001: the route is approval-gated, so a 202 answers the approval request instead of the ticket.
    // Nothing was created: name the request and keep the dialog open with what the user typed.
    if (pendingApproval(answer, 'ticket.create')) {
      const hold = { requestId: answer.id, fingerprint: requestFingerprint(formValues) }
      heldRequests.hold(createHoldKey.value, hold)
      heldCreate.value = hold
      toast.success(t('tickets.toast.createPendingApproval', { id: answer.id }))
      return
    }
    toast.success(t('tickets.toast.created'))
    emit('created')
    emit('update:open', false)
    resetForm()
  } catch (error: unknown) {
    toast.error(extractApiError(error))
  }
})
</script>
