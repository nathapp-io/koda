<script setup lang="ts">
import { computed, ref } from 'vue'
import { useForm } from 'vee-validate'
import { z } from 'zod'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import type { MissionItemDto } from '~/lib/fleet-missions'
const props = defineProps<{ missionId: string; item: MissionItemDto; slug: string; blocked?: boolean; refresh: () => Promise<void> }>()
const { t } = useI18n()
const api = useFleetMissions(props.slug)
const toast = useAppToast()
const requestId = ref<string|null>(null)
const schema = computed(() => toTypedSchema(z.object({ answer: z.string().trim().min(1, t('fleet.missions.answer.required')).max(4000, t('fleet.missions.answer.tooLong')) })))
const { defineField, errors, handleSubmit, isSubmitting } = useForm({ validationSchema: schema, initialValues: { answer: '' } })
const [answer, attrs] = defineField('answer')
const submit = handleSubmit(async values => {
  try { const result = await api.answer(props.missionId, props.item.id, values.answer.trim()); requestId.value = result.kind === 'pending' ? result.request.id : null; toast.success(t(result.kind === 'pending' ? 'fleet.missions.answer.approvalRequested' : 'fleet.missions.answer.success')) }
  catch (err: unknown) { toast.error(extractApiError(err)) }
  finally { await props.refresh() }
})
</script>
<template><form novalidate class="space-y-2 border-t border-border pt-3" @submit.prevent="submit"><label class="block text-sm font-medium">{{ t('fleet.missions.answer.label') }}<textarea v-model="answer" v-bind="attrs" maxlength="4000" class="mt-1 w-full rounded-md border border-input bg-background px-3 py-2" :disabled="blocked || isSubmitting" /></label><p v-if="errors.answer" role="alert" class="text-sm text-status-rejected">{{ errors.answer }}</p><button type="submit" :disabled="blocked || isSubmitting">{{ t('fleet.missions.answer.submit') }}</button><NuxtLink v-if="requestId" class="underline" :to="`/${slug}/approvals?id=${encodeURIComponent(requestId)}`">{{ t('fleet.missions.detail.openApprovals') }}</NuxtLink></form></template>
