<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import { inboxHref } from '~/lib/approval-requests'
import { buildMissionLimitsSchema, limitsNeedApproval, toMissionLimitsBody } from '~/lib/mission-limits'
import type { MissionLimitsValues } from '~/lib/mission-limits'
import type { MissionChangeDto, MissionDetailDto } from '~/lib/fleet-missions'
import { MISSION_BUTTON_CLASS } from '~/lib/fleet-missions'

const props = defineProps<{ mission: MissionDetailDto; slug: string; canSteer: boolean; refresh: () => Promise<void> }>()
const { t, locale } = useI18n()
const api = useFleetMissions(props.slug)
const members = useProjectMemberNames(props.slug)
const editing = ref(false), snapshot = ref<MissionDetailDto | null>(null), busy = ref(false), refusal = ref('')
const pendingId = ref('')
const validationErrors = ref<Record<string, string>>({})
function validateLocalizedValues() {
  if (!snapshot.value) return false
  const result = buildMissionLimitsSchema(t, snapshot.value).safeParse(form.values)
  validationErrors.value = result.success ? {} : Object.fromEntries(result.error.issues.map(issue => [String(issue.path[0] ?? ''), issue.message]))
  return result.success
}
watch(locale, () => { if (Object.keys(validationErrors.value).length) validateLocalizedValues() })
const approvedChanges = computed(() => [...(props.mission.changes ?? [])].sort((a,b) => b.createdAt.localeCompare(a.createdAt)))
const initial = (mission: MissionDetailDto): MissionLimitsValues => ({ costCapUsd:Number(mission.costCapUsd), maxPhases:mission.maxPhases, model:mission.model, reviewModel:mission.reviewModel ?? '' })
const form = useForm<MissionLimitsValues>({ initialValues:initial(props.mission), validationSchema:computed(() => snapshot.value ? toTypedSchema(buildMissionLimitsSchema(t,snapshot.value)) : undefined) })
const different = computed(() => snapshot.value !== null && Object.keys(toMissionLimitsBody(form.values as MissionLimitsValues,snapshot.value)).length > 0)
const ask = computed(() => snapshot.value !== null && limitsNeedApproval(form.values as MissionLimitsValues,snapshot.value))
const formErrors = computed(() => form.errors.value)
function open() { snapshot.value=props.mission; form.resetForm({ values:initial(props.mission) }); validationErrors.value={}; refusal.value=''; pendingId.value=''; editing.value=true }
function close() { editing.value=false; snapshot.value=null; validationErrors.value={}; refusal.value='' }
function actor(id: string) { return members.nameOf(id) ?? id }
function setNumber(field: 'costCapUsd' | 'maxPhases', event: Event) { form.setFieldValue(field, Number((event.target as HTMLInputElement).value)) }
function setText(field: 'model' | 'reviewModel', event: Event) { form.setFieldValue(field, (event.target as HTMLInputElement).value) }
const changedFields = (change: MissionChangeDto) => {
  const fields: string[]=[]
  for (const key of ['costCapUsd','maxPhases','model','reviewModel'] as const) if (change.before[key] !== change.after[key]) fields.push(`${t(`fleet.missions.limits.fields.${key}`)}: ${change.before[key] ?? '—'} → ${change.after[key] ?? '—'}`)
  return fields
}
async function submit() {
  if (busy.value || !snapshot.value) return
  // Claim the submission before validation yields: rapid submit events must not validate concurrently.
  busy.value=true
  try {
    if (!validateLocalizedValues()) return
    const validation = await form.validate()
    if (!validation.valid || !different.value || !snapshot.value) return
    validationErrors.value={}; refusal.value=''; pendingId.value=''
    const result=await api.changeLimits(props.mission.id,toMissionLimitsBody(form.values as MissionLimitsValues,snapshot.value))
    if (result.kind==='pending') pendingId.value=result.request.id
    else { close(); await props.refresh() }
  } catch (err: unknown) { refusal.value=extractApiError(err) }
  finally { busy.value=false }
}
</script>
<template><section v-if="canSteer && ['RUNNING','PAUSED'].includes(mission.state)" class="space-y-3" data-testid="mission-limits">
  <div class="flex items-center justify-between gap-2"><h2 class="text-sm font-medium">{{ t('fleet.missions.limits.title') }}</h2><button v-if="!editing" type="button" :class="MISSION_BUTTON_CLASS" @click="open">{{ t('fleet.missions.limits.change') }}</button></div>
  <form v-if="editing" class="space-y-4 rounded-md border border-border p-4" @submit.prevent="submit">
    <div class="grid gap-4 sm:grid-cols-2">
      <label class="space-y-1 text-sm">{{ t('fleet.missions.limits.budget') }}<input :value="form.values.costCapUsd" @input="setNumber('costCapUsd',$event)" data-testid="mission-budget" type="number" min="0.0001" step="0.0001" class="w-full rounded-md border border-input bg-background px-3 py-2"><span v-if="validationErrors.costCapUsd || formErrors.costCapUsd" role="alert">{{ validationErrors.costCapUsd || formErrors.costCapUsd }}</span></label>
      <label class="space-y-1 text-sm">{{ t('fleet.missions.limits.maxPhases') }}<input :value="form.values.maxPhases" @input="setNumber('maxPhases',$event)" data-testid="mission-max-phases" type="number" class="w-full rounded-md border border-input bg-background px-3 py-2"><span v-if="validationErrors.maxPhases || formErrors.maxPhases" role="alert">{{ validationErrors.maxPhases || formErrors.maxPhases }}</span></label>
      <label class="space-y-1 text-sm">{{ t('fleet.missions.limits.buildModel') }}<input :value="form.values.model" @input="setText('model',$event)" data-testid="mission-build-model" class="w-full rounded-md border border-input bg-background px-3 py-2"><span v-if="validationErrors.model || formErrors.model" role="alert">{{ validationErrors.model || formErrors.model }}</span></label>
      <label v-if="snapshot?.reviewModel !== null" class="space-y-1 text-sm">{{ t('fleet.missions.limits.reviewModel') }}<input :value="form.values.reviewModel" @input="setText('reviewModel',$event)" data-testid="mission-review-model" class="w-full rounded-md border border-input bg-background px-3 py-2"><span v-if="validationErrors.reviewModel || formErrors.reviewModel" role="alert">{{ validationErrors.reviewModel || formErrors.reviewModel }}</span></label>
    </div>
    <p class="text-sm text-muted-foreground">{{ t('fleet.missions.limits.note', { spent: snapshot?.spentUsd, phases: snapshot?.phases.length }) }}</p>
    <p v-if="refusal" role="alert" class="text-sm text-status-rejected">{{ refusal }}</p>
    <div v-if="pendingId" class="text-sm"><NuxtLink class="underline" :to="inboxHref(slug,pendingId)">{{ t('fleet.missions.limits.approvalLink') }}</NuxtLink></div>
    <div class="flex justify-end gap-2"><button type="button" :class="MISSION_BUTTON_CLASS" @click="close">{{ t('common.cancel') }}</button><button type="submit" :class="MISSION_BUTTON_CLASS" :disabled="!different || busy">{{ t(ask ? 'fleet.missions.limits.ask' : 'fleet.missions.limits.save') }}</button></div>
  </form>
  <div v-if="mission.changes?.length" class="space-y-2"><h3 class="text-sm font-medium">{{ t('fleet.missions.limits.history') }}</h3><article v-for="change in approvedChanges" :key="change.id" class="space-y-1 rounded-md border border-border p-3 text-sm">
    <p v-for="line in changedFields(change)" :key="line">{{ line }}</p><p class="text-muted-foreground">{{ t('fleet.missions.limits.askedBy',{name:actor(change.askedBy.id)}) }}<template v-if="change.approvedById"> · {{ t('fleet.missions.limits.approvedBy',{name:actor(change.approvedById)}) }}</template> · {{ change.createdAt }}</p>
    <p>{{ t(`fleet.missions.limits.outcome.${change.outcome ?? 'pending'}`) }}</p><NuxtLink v-if="!change.outcome && change.approvalRequestId" class="underline" :to="inboxHref(slug,change.approvalRequestId)">{{ t('fleet.missions.limits.approvalLink') }}</NuxtLink>
  </article></div>
</section></template>
