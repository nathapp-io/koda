<script setup lang="ts">
import { computed, watch } from 'vue'
import { useForm } from 'vee-validate'
import { z } from 'zod'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import { MISSION_BUTTON_CLASS, missionAnswerHoldKey } from '~/lib/fleet-missions'
import type { MissionItemDto } from '~/lib/fleet-missions'
const props = defineProps<{ missionId: string; item: MissionItemDto; slug: string; blocked?: boolean; refresh: () => Promise<void> }>()
const { t } = useI18n()
const api = useFleetMissions(props.slug)
const toast = useAppToast()
const held = useHeldRequests()
const inbox = useApprovalInbox()
const holdKey = missionAnswerHoldKey(props.missionId, props.item.id)
const heldRequest = computed(() => held.held(holdKey))
const requestId = computed(() => heldRequest.value?.requestId ?? null)
const blockedByApproval = computed(() => heldRequest.value !== null)
async function releaseSettledHold() {
  const current = heldRequest.value
  if (!current) return
  if (props.item.answer) { held.release(holdKey); return }
  try { const request = await inbox.get(current.requestId); if (request.status !== 'pending') held.release(holdKey) } catch { /* Keep the hold on a failed read. */ }
}
watch(() => props.item, () => { void releaseSettledHold() })
const schema = computed(() => toTypedSchema(z.object({ answer: z.string().trim().min(1, t('fleet.missions.answer.required')).max(4000, t('fleet.missions.answer.tooLong')) })))
const { defineField, errors, handleSubmit, isSubmitting } = useForm({ validationSchema: schema, initialValues: { answer: '' } })
const [answer, attrs] = defineField('answer')
const submit = handleSubmit(async values => {
  try { const result = await api.answer(props.missionId, props.item.id, values.answer.trim()); if (result.kind === 'pending') held.hold(holdKey, { requestId: result.request.id, fingerprint: requestFingerprint({ answer: values.answer.trim() }) }); toast.success(t(result.kind === 'pending' ? 'fleet.missions.answer.approvalRequested' : 'fleet.missions.answer.success')) }
  catch (err: unknown) { toast.error(extractApiError(err)) }
  finally { await props.refresh(); await releaseSettledHold() }
})
</script>
<template><form novalidate class="space-y-2 border-t border-border pt-3" @submit.prevent="submit"><label class="block text-sm font-medium">{{ t('fleet.missions.answer.label') }}<textarea :value="answer" v-bind="attrs" maxlength="4000" class="mt-1 w-full rounded-md border border-input bg-background px-3 py-2" :disabled="blocked || blockedByApproval || isSubmitting" @input="answer = ($event.target as HTMLTextAreaElement).value" /></label><p v-if="errors.answer" role="alert" class="text-sm text-status-rejected">{{ errors.answer }}</p><button type="submit" :class="MISSION_BUTTON_CLASS" :disabled="blocked || blockedByApproval || isSubmitting">{{ t('fleet.missions.answer.submit') }}</button><NuxtLink v-if="requestId" class="underline" :to="`/${slug}/approvals?id=${encodeURIComponent(requestId)}`">{{ t('fleet.missions.detail.openApprovals') }}</NuxtLink></form></template>
