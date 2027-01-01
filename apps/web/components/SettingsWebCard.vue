<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { z } from 'zod'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { FORM_FIELD_CLASS, FORM_LABEL_CLASS } from '~/lib/form-control'

const props = defineProps<{ project: { slug: string; webEnabled: boolean; webSearchBackend: string | null; webSearchBaseUrl: string | null } }>()
const emit = defineEmits<{ (e: 'saved'): void }>()
const { t } = useI18n()
const { $api } = useApi()
const toast = useAppToast()
const { permissions } = useProjectPermissions(props.project.slug)
const can = (key: string) => permissions.value.has(key)
const enabled = ref(props.project.webEnabled)
const backend = ref<string | null>(props.project.webSearchBackend)
const busy = ref(false)
const status = ref<string | null>(null)
const statusBackend = computed(() => ['tavily', 'brave', 'exa'].includes(backend.value ?? '') ? backend.value : null)
const schema = computed(() => toTypedSchema(z.object({ baseUrl: z.string().url(t('projects.settings.web.baseUrlInvalid')).refine(v => /^https?:\/\//i.test(v), t('projects.settings.web.baseUrlInvalid')) })))
const { defineField, errors, handleSubmit, isSubmitting, setFieldValue } = useForm({ validationSchema: schema, initialValues: { baseUrl: props.project.webSearchBaseUrl ?? '' } })
const [baseUrl] = defineField('baseUrl')
watch(() => props.project, project => { enabled.value = project.webEnabled; backend.value = project.webSearchBackend; setFieldValue('baseUrl', project.webSearchBaseUrl ?? '') })
let statusRequestGeneration = 0
watch([statusBackend, () => can('project.credential.read')], async ([provider, allowed]) => {
  const generation = ++statusRequestGeneration
  status.value = null
  if (!provider || !allowed) return
  try {
    const result = await $api.get<{ status: string }>(apiPath`/projects/${props.project.slug}/provider-credentials/status/${provider}`)
    if (generation === statusRequestGeneration) status.value = result.status
  } catch {
    if (generation === statusRequestGeneration) status.value = null
  }
}, { immediate: true })
async function update(field: 'webEnabled' | 'webSearchBackend', value: boolean | string | null) {
  const previous = field === 'webEnabled' ? enabled.value : backend.value
  if (field === 'webEnabled') enabled.value = value as boolean
  else backend.value = value as string | null
  busy.value = true
  try { await $api.patch(apiPath`/projects/${props.project.slug}`, { [field]: value }); emit('saved') }
  catch (err) { if (field === 'webEnabled') enabled.value = previous as boolean; else backend.value = previous as string | null; toast.error(extractApiError(err)) }
  finally { busy.value = false }
}
const saveBaseUrl = handleSubmit(async ({ baseUrl: value }) => {
  if (value === (props.project.webSearchBaseUrl ?? '')) return
  const savedValue = props.project.webSearchBaseUrl ?? ''
  try { await $api.patch(apiPath`/projects/${props.project.slug}`, { webSearchBaseUrl: value }); emit('saved') }
  catch (err) { setFieldValue('baseUrl', savedValue); toast.error(extractApiError(err)) }
})
</script>

<template>
  <section class="rounded-md border border-border p-6 space-y-4" data-testid="settings-web-card">
    <header><h2 class="text-lg font-semibold">{{ t('projects.settings.web.title') }}</h2><p class="text-sm text-muted-foreground">{{ t('projects.settings.web.description') }}</p></header>
    <p class="text-sm text-muted-foreground">{{ t('projects.settings.web.exposure') }}</p>
    <label class="flex items-center gap-2"><input data-testid="web-enabled" type="checkbox" :checked="enabled" :disabled="!can('project.update') || busy" @change="update('webEnabled', ($event.target as HTMLInputElement).checked)"><span>{{ t('projects.settings.web.enabled') }}</span></label>
    <div class="space-y-2"><label for="web-backend" :class="FORM_LABEL_CLASS">{{ t('projects.settings.web.backend') }}</label><select id="web-backend" data-testid="web-backend" :class="FORM_FIELD_CLASS" :value="backend ?? ''" :disabled="!can('project.update') || busy" @change="update('webSearchBackend', ($event.target as HTMLSelectElement).value || null)"><option value="">{{ t('projects.settings.web.none') }}</option><option value="tavily">Tavily</option><option value="brave">Brave</option><option value="exa">Exa</option><option value="searxng">SearXNG</option></select></div>
    <p v-if="statusBackend && status === 'available'" role="status">{{ t('projects.settings.web.keyAvailable') }}</p>
    <p v-else-if="statusBackend && status === 'missing'" role="status">{{ t('projects.settings.web.keyMissing') }} <a :href="`?tab=provider-keys`">{{ t('projects.settings.web.providerKeysLink') }}</a></p>
    <p v-else-if="statusBackend && status === 'vault_off'" role="status">{{ t('projects.settings.web.vaultOff') }}</p>
    <form v-if="backend === 'searxng'" data-testid="web-url-form" class="space-y-2" @submit.prevent="saveBaseUrl"><label for="web-base-url" :class="FORM_LABEL_CLASS">{{ t('projects.settings.web.baseUrl') }}</label><input id="web-base-url" :value="baseUrl" data-testid="web-base-url" type="url" :class="FORM_FIELD_CLASS" :aria-invalid="errors.baseUrl ? true : undefined" :aria-describedby="errors.baseUrl ? 'web-base-url-error' : undefined" :disabled="!can('project.update') || isSubmitting" @input="setFieldValue('baseUrl', ($event.target as HTMLInputElement).value)"><p v-if="errors.baseUrl" id="web-base-url-error" role="alert">{{ errors.baseUrl }}</p><Button type="submit" :disabled="!can('project.update') || isSubmitting">{{ t('projects.settings.save') }}</Button></form>
  </section>
</template>
