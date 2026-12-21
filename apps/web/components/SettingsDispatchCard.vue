<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { buildRecommendedProfilesSchema, chainKey } from '~/lib/settings-dispatch'
import FleetTokenListInput from '~/components/fleet/FleetTokenListInput.vue'

const props = defineProps<{ project: { slug: string; recommendedProfiles?: string[] } }>()
const emit = defineEmits<{ (e: 'saved'): void }>()
const { t } = useI18n()
const { $api } = useApi()
const toast = useAppToast()
const { permissions } = useProjectPermissions(props.project.slug)
const canUpdate = computed(() => permissions.value.has('project.update'))
const busy = ref(false)
const notice = ref('')
const dispatchOptions = useFleetDispatchOptions(props.project.slug)
const suggestions = computed(() => dispatchOptions.profileOptions.value)
const descriptions = computed(() => dispatchOptions.profileDescriptions.value)

/** The chain this card last agreed with, so a refresh that does not touch the chain keeps the edits. */
const syncedChain = ref(chainKey(props.project.recommendedProfiles))
/** The chain a real recommendation change brought while the person had unsaved edits (a kept conflict). */
const incomingChain = ref<string[] | null>(null)

const { handleSubmit, errors, values: formValues, setFieldValue } = useForm({
  validationSchema: toTypedSchema(buildRecommendedProfilesSchema(t)),
  initialValues: { recommendedProfiles: [...(props.project.recommendedProfiles ?? [])] },
})
const chain = computed<string[]>(() => formValues.recommendedProfiles ?? [])

function applyChain(next: readonly string[]): void {
  setFieldValue('recommendedProfiles', [...next])
}

/**
 * `project` is the whole project row, so every settings refresh (another card saved, the thread-PR toggle) hands
 * this card a new object. Only a change of the chain itself is a change of this card's data (B1).
 */
watch(() => props.project, (project) => {
  const incoming = project.recommendedProfiles ?? []
  const incomingKey = chainKey(incoming)
  if (incomingKey === syncedChain.value) return
  const editsKey = chainKey(chain.value)
  // The saved chain (after an approval, or a save of our own): nothing to resynchronize.
  if (editsKey === incomingKey) {
    syncedChain.value = incomingKey
    incomingChain.value = null
    return
  }
  // Clean edits: follow the new recommendation.
  if (editsKey === syncedChain.value) {
    applyChain(incoming)
    syncedChain.value = incomingKey
    incomingChain.value = null
    return
  }
  // Unsaved edits meet a changed recommendation: keep the edits and offer the recommendation.
  syncedChain.value = incomingKey
  incomingChain.value = [...incoming]
})

function useRecommendations(): void {
  applyChain(incomingChain.value ?? [])
  incomingChain.value = null
}

// A person who types the offered chain themselves has resolved the conflict by hand.
watch(chain, (next) => {
  if (incomingChain.value && chainKey(next) === chainKey(incomingChain.value)) incomingChain.value = null
})

onMounted(() => { void dispatchOptions.load().catch(() => undefined) })

const onSubmit = handleSubmit(async values => {
  if (!canUpdate.value || busy.value) return
  busy.value = true
  notice.value = ''
  const sent = [...values.recommendedProfiles]
  try {
    const result = await $api.patch<unknown | ApprovalRequestSummary>(apiPath`/projects/${props.project.slug}`, { recommendedProfiles: sent })
    if (pendingApproval(result, 'project.update')) {
      notice.value = t('projects.settings.dispatch.pending', { id: result.id })
      return
    }
    // The server stored exactly this chain, so the refresh the page starts must not read it as an outside change.
    syncedChain.value = chainKey(sent)
    incomingChain.value = null
    toast.success(t('projects.settings.updated'))
    emit('saved')
  } catch (err) {
    toast.error(extractApiError(err))
  } finally {
    busy.value = false
  }
})
</script>

<template>
  <section class="rounded-md border border-border p-6 space-y-4" data-testid="settings-dispatch-card">
    <header><h2 id="settings-dispatch-profiles-heading" class="text-lg font-semibold">{{ t('projects.settings.dispatch.title') }}</h2><p class="text-sm text-muted-foreground">{{ t('projects.settings.dispatch.description') }}</p></header>
    <FleetTokenListInput
      :model-value="chain"
      test-id="settings-dispatch-profiles"
      labelledby="settings-dispatch-profiles-heading"
      :suggestions="suggestions"
      :descriptions="descriptions"
      collapsible
      :disabled="!canUpdate || busy"
      @update:model-value="applyChain"
    />
    <p v-if="errors.recommendedProfiles" role="alert" class="text-sm text-status-rejected" data-testid="settings-dispatch-profiles-error">{{ errors.recommendedProfiles }}</p>
    <div v-if="incomingChain" class="flex flex-wrap items-center gap-2" data-testid="settings-dispatch-conflict">
      <p class="text-sm text-muted-foreground">{{ t('projects.settings.dispatch.conflict', { chain: incomingChain.join(', ') }) }}</p>
      <button type="button" class="text-sm underline underline-offset-2" data-testid="settings-dispatch-conflict-apply" @click="useRecommendations">{{ t('projects.settings.dispatch.conflictApply') }}</button>
    </div>
    <button data-testid="settings-dispatch-save" type="button" :disabled="!canUpdate || busy" @click="onSubmit">{{ t('projects.settings.dispatch.save') }}</button>
    <p v-if="notice" role="status" data-testid="settings-dispatch-pending">{{ notice }}</p>
  </section>
</template>
