<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import FleetTokenListInput from '~/components/fleet/FleetTokenListInput.vue'

const props = defineProps<{ project: { slug: string; recommendedProfiles?: string[] } }>()
const emit = defineEmits<{ (e: 'saved'): void }>()
const { t } = useI18n()
const { $api } = useApi()
const toast = useAppToast()
const { permissions } = useProjectPermissions(props.project.slug)
const canUpdate = computed(() => permissions.value.has('project.update'))
const profiles = ref([...(props.project.recommendedProfiles ?? [])])
const busy = ref(false)
const notice = ref('')
const dispatchOptions = useFleetDispatchOptions(props.project.slug)
const suggestions = computed(() => dispatchOptions.profileOptions.value)
const descriptions = computed(() => dispatchOptions.profileDescriptions.value)
watch(() => props.project, project => { profiles.value = [...(project.recommendedProfiles ?? [])] })
onMounted(() => { void dispatchOptions.load().catch(() => undefined) })

async function save(): Promise<void> {
  if (!canUpdate.value || busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const result = await $api.patch<unknown | ApprovalRequestSummary>(apiPath`/projects/${props.project.slug}`, { recommendedProfiles: [...profiles.value] })
    if (pendingApproval(result, 'project.update')) {
      notice.value = t('projects.settings.dispatch.pending', { id: result.id })
      return
    }
    toast.success(t('projects.settings.updated'))
    emit('saved')
  } catch (err) {
    toast.error(extractApiError(err))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="rounded-md border border-border p-6 space-y-4" data-testid="settings-dispatch-card">
    <header><h2 class="text-lg font-semibold">{{ t('projects.settings.dispatch.title') }}</h2><p class="text-sm text-muted-foreground">{{ t('projects.settings.dispatch.description') }}</p></header>
    <FleetTokenListInput v-model="profiles" test-id="settings-dispatch-profiles" :suggestions="suggestions" :descriptions="descriptions" collapsible :disabled="!canUpdate || busy" />
    <button data-testid="settings-dispatch-save" type="button" :disabled="!canUpdate || busy" @click="save">{{ t('projects.settings.dispatch.save') }}</button>
    <p v-if="notice" role="status" data-testid="settings-dispatch-pending">{{ notice }}</p>
  </section>
</template>
