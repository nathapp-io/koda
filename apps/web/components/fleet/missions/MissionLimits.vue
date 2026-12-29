<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import { inboxHref } from '~/lib/approval-requests'
import { useLocalDates } from '~/lib/local-dates'
import { buildMissionLimitsSchema, limitsNeedApproval, toMissionLimitsBody } from '~/lib/mission-limits'
import type { MissionLimitsValues } from '~/lib/mission-limits'
import type { MissionChangeDto, MissionDetailDto } from '~/lib/fleet-missions'
import { MISSION_BUTTON_CLASS } from '~/lib/fleet-missions'

const props = defineProps<{ mission: MissionDetailDto; slug: string; canSteer: boolean; refresh: () => Promise<void> }>()
const i18n = useI18n()
const { t, locale } = i18n
const dates = useLocalDates(i18n)
const api = useFleetMissions(props.slug)
const members = useProjectMemberNames(props.slug)
const editing = ref(false), snapshot = ref<MissionDetailDto | null>(null), busy = ref(false), refusal = ref('')
const pendingId = ref('')
const validationErrors = ref<Record<string, string>>({})
const live = computed(() => ['RUNNING', 'PAUSED'].includes(props.mission.state))
/**
 * Who may change the limits: a viewer holding `fleet.mission.steer` while the mission is live. The
 * history is everybody's, and outlives the mission, so it is shown on its own (US-006).
 */
const canEdit = computed(() => props.canSteer && live.value)
const approvedChanges = computed(() => [...(props.mission.changes ?? [])].sort((a,b) => b.createdAt.localeCompare(a.createdAt)))
const shows = computed(() => canEdit.value || approvedChanges.value.length > 0)
const initial = (mission: MissionDetailDto): MissionLimitsValues => ({ costCapUsd:Number(mission.costCapUsd), maxPhases:mission.maxPhases, model:mission.model, reviewModel:mission.reviewModel ?? '' })
const form = useForm<MissionLimitsValues>({ initialValues:initial(props.mission), validationSchema:computed(() => snapshot.value ? toTypedSchema(buildMissionLimitsSchema(t,snapshot.value)) : undefined) })
/** The fields as the schema normalizes them: a model pasted with spaces around it is the model itself. */
const entered = computed<MissionLimitsValues>(() => {
  const values = form.values as MissionLimitsValues
  return { ...values, model:String(values.model ?? '').trim(), reviewModel:String(values.reviewModel ?? '').trim() }
})
const different = computed(() => snapshot.value !== null && Object.keys(toMissionLimitsBody(entered.value,snapshot.value)).length > 0)
const ask = computed(() => snapshot.value !== null && limitsNeedApproval(entered.value,snapshot.value))
const formErrors = computed(() => form.errors.value)
/** The values the schema accepted, or null with the first message for each field, as vee-validate shows it. */
function validateLocalizedValues(): MissionLimitsValues | null {
  if (!snapshot.value) return null
  const result = buildMissionLimitsSchema(t, snapshot.value).safeParse(entered.value)
  validationErrors.value = result.success ? {} : Object.fromEntries([...result.error.issues].reverse().map(issue => [String(issue.path[0] ?? ''), issue.message]))
  return result.success ? result.data : null
}
// A message shown while typing is vee-validate's own and keeps its language, so either kind is checked again.
watch(locale, () => { if (Object.keys(validationErrors.value).length || Object.keys(formErrors.value).length) validateLocalizedValues() })
/** While an error shows, a changed field checks the form again: a corrected value clears its alert. */
function revalidate() { if (Object.keys(validationErrors.value).length) validateLocalizedValues() }
function open() { snapshot.value=props.mission; form.resetForm({ values:initial(props.mission) }); validationErrors.value={}; refusal.value=''; pendingId.value=''; editing.value=true }
function close() { editing.value=false; snapshot.value=null; validationErrors.value={}; refusal.value='' }
/** The highest phase that started: a retried phase has two rows with one number. */
const startedPhases = computed(() => (snapshot.value?.phases ?? []).reduce((highest, phase) => Math.max(highest, phase.number), 0))
function actor(id: string) { return members.nameOf(id) ?? id }
function setNumber(field: 'costCapUsd' | 'maxPhases', event: Event) { form.setFieldValue(field, Number((event.target as HTMLInputElement).value)); revalidate() }
function setText(field: 'model' | 'reviewModel', event: Event) { form.setFieldValue(field, (event.target as HTMLInputElement).value); revalidate() }
const changedFields = (change: MissionChangeDto) => {
  const fields: string[]=[]
  for (const key of ['costCapUsd','maxPhases','model','reviewModel'] as const) if (change.before[key] !== change.after[key]) fields.push(`${t(`fleet.missions.limits.fields.${key}`)}: ${change.before[key] ?? '—'} → ${change.after[key] ?? '—'}`)
  return fields
}
async function submit() {
  const mission = snapshot.value
  if (busy.value || !mission) return
  // Claim the submission before validation yields: rapid submit events must not validate concurrently.
  busy.value=true
  try {
    const values = validateLocalizedValues()
    if (values === null) return
    const validation = await form.validate()
    if (!validation.valid || !different.value) return
    // The body is built from what the schema accepted, so the API gets the trimmed model it checks.
    const body = toMissionLimitsBody(values, mission)
    if (Object.keys(body).length === 0) return
    validationErrors.value={}; refusal.value=''; pendingId.value=''
    const result=await api.changeLimits(props.mission.id, body)
    if (result.kind==='pending') pendingId.value=result.request.id
    else { close(); await props.refresh() }
  } catch (err: unknown) { refusal.value=extractApiError(err) }
  finally { busy.value=false }
}
</script>
<template><section v-if="shows" class="space-y-3" data-testid="mission-limits">
  <div class="flex items-center justify-between gap-2"><h2 class="text-sm font-medium">{{ t('fleet.missions.limits.title') }}</h2><button v-if="canEdit && !editing" type="button" :class="MISSION_BUTTON_CLASS" @click="open">{{ t('fleet.missions.limits.change') }}</button></div>
  <form v-if="editing && canEdit" class="space-y-4 rounded-md border border-border p-4" @submit.prevent="submit">
    <div class="grid gap-4 sm:grid-cols-2">
      <label class="space-y-1 text-sm">{{ t('fleet.missions.limits.budget') }}<input :value="form.values.costCapUsd" @input="setNumber('costCapUsd',$event)" data-testid="mission-budget" type="number" min="0.0001" step="0.0001" class="w-full rounded-md border border-input bg-background px-3 py-2"><span v-if="validationErrors.costCapUsd || formErrors.costCapUsd" role="alert">{{ validationErrors.costCapUsd || formErrors.costCapUsd }}</span></label>
      <label class="space-y-1 text-sm">{{ t('fleet.missions.limits.maxPhases') }}<input :value="form.values.maxPhases" @input="setNumber('maxPhases',$event)" data-testid="mission-max-phases" type="number" class="w-full rounded-md border border-input bg-background px-3 py-2"><span v-if="validationErrors.maxPhases || formErrors.maxPhases" role="alert">{{ validationErrors.maxPhases || formErrors.maxPhases }}</span></label>
      <label class="space-y-1 text-sm">{{ t('fleet.missions.limits.buildModel') }}<input :value="form.values.model" @input="setText('model',$event)" data-testid="mission-build-model" class="w-full rounded-md border border-input bg-background px-3 py-2"><span v-if="validationErrors.model || formErrors.model" role="alert">{{ validationErrors.model || formErrors.model }}</span></label>
      <label v-if="snapshot?.reviewModel !== null" class="space-y-1 text-sm">{{ t('fleet.missions.limits.reviewModel') }}<input :value="form.values.reviewModel" @input="setText('reviewModel',$event)" data-testid="mission-review-model" class="w-full rounded-md border border-input bg-background px-3 py-2"><span v-if="validationErrors.reviewModel || formErrors.reviewModel" role="alert">{{ validationErrors.reviewModel || formErrors.reviewModel }}</span></label>
    </div>
    <p class="text-sm text-muted-foreground">{{ t('fleet.missions.limits.note', { spent: snapshot?.spentUsd, phases: startedPhases }) }}</p>
    <p v-if="refusal" role="alert" class="text-sm text-status-rejected">{{ refusal }}</p>
    <div v-if="pendingId" class="text-sm"><NuxtLink class="underline" :to="inboxHref(slug,pendingId)">{{ t('fleet.missions.limits.approvalLink') }}</NuxtLink></div>
    <div class="flex justify-end gap-2"><button type="button" :class="MISSION_BUTTON_CLASS" @click="close">{{ t('common.cancel') }}</button><button type="submit" :class="MISSION_BUTTON_CLASS" :disabled="!different || busy">{{ t(ask ? 'fleet.missions.limits.ask' : 'fleet.missions.limits.save') }}</button></div>
  </form>
  <div v-if="approvedChanges.length" class="space-y-2"><h3 class="text-sm font-medium">{{ t('fleet.missions.limits.history') }}</h3><article v-for="change in approvedChanges" :key="change.id" class="space-y-1 rounded-md border border-border p-3 text-sm">
    <p v-for="line in changedFields(change)" :key="line">{{ line }}</p><p class="text-muted-foreground">{{ t('fleet.missions.limits.askedBy',{name:actor(change.askedBy.id)}) }}<template v-if="change.approvedById"> · {{ t('fleet.missions.limits.approvedBy',{name:actor(change.approvedById)}) }}</template> · {{ dates.dateTime(change.createdAt) }}</p>
    <p>{{ t(`fleet.missions.limits.outcome.${change.outcome ?? 'pending'}`) }}</p><NuxtLink v-if="!change.outcome && change.approvalRequestId" class="underline" :to="inboxHref(slug,change.approvalRequestId)">{{ t('fleet.missions.limits.approvalLink') }}</NuxtLink>
  </article></div>
</section></template>
