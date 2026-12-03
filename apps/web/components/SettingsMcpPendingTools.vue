<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'

interface PendingTool { name: string; reason: string; schemaHash: string; description: string; at: string }
interface McpServerTools {
  serverId: string
  approvedTools: Record<string, string>
  readOnlyTools: string[]
  pendingTools: PendingTool[]
}
const props = defineProps<{ slug: string; server: McpServerTools }>()
const emit = defineEmits<{ (event: 'saved'): void }>()
const { $api } = useApi()
const { t } = useI18n()
const { permissions } = useProjectPermissions(props.slug)
const canUpdate = computed(() => permissions.value.has('project.update'))
const selectedApproved = ref<Record<string, boolean>>({})
const selectedPending = ref<Record<string, boolean>>({})
const readOnly = ref<Record<string, boolean>>({})
const busy = ref(false)
const pending = ref(false)
const error = ref('')
function resetDraft() {
  selectedApproved.value = Object.fromEntries(Object.keys(props.server.approvedTools ?? {}).map(name => [name, true] as const))
  selectedPending.value = Object.fromEntries((props.server.pendingTools ?? []).map(tool => [tool.name, false] as const))
  readOnly.value = Object.fromEntries(Object.keys(props.server.approvedTools ?? {}).map(name => [name, (props.server.readOnlyTools ?? []).includes(name)] as const))
  for (const tool of props.server.pendingTools ?? []) {
    if (!(tool.name in readOnly.value)) readOnly.value[tool.name] = false
  }
  pending.value = false
  error.value = ''
}
watch(() => props.server, resetDraft, { immediate: true, deep: true })
const hasTools = computed(() => Object.keys(props.server.approvedTools ?? {}).length > 0 || (props.server.pendingTools ?? []).length > 0)
async function save() {
  error.value = ''
  pending.value = false
  busy.value = true
  const hashes: Record<string, string> = Object.fromEntries(Object.entries(props.server.approvedTools ?? {}).filter(([name]) => selectedApproved.value[name]))
  for (const tool of props.server.pendingTools ?? []) {
    if (selectedPending.value[tool.name]) hashes[tool.name] = tool.schemaHash
  }
  const tools = Object.entries(hashes).map(([name, schemaHash]) => ({ name, schemaHash }))
  const body = { tools, readOnly: tools.filter(tool => readOnly.value[tool.name]).map(tool => tool.name) }
  try {
    const result = await $api.post(apiPath`/projects/${props.slug}/mcp-servers/${props.server.serverId}/approve`, body)
    if (pendingApproval(result, 'project.update')) { pending.value = true; return }
    emit('saved')
  } catch (err) {
    error.value = extractApiError(err)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="space-y-3" data-testid="mcp-pending-tools">
    <p v-if="pending" role="status" data-testid="mcp-tools-pending">{{ t('projects.settings.mcp.pendingApproval') }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!hasTools" class="text-sm text-muted-foreground">{{ t('projects.settings.mcp.pending.none') }}</p>
    <template v-else>
      <div v-for="tool in server.pendingTools" :key="`pending-${tool.name}`" class="rounded border border-border p-3 space-y-2">
        <p class="font-medium">{{ tool.name }}</p>
        <p class="text-sm text-muted-foreground">{{ tool.reason }}</p>
        <p class="text-sm">{{ tool.description }}</p>
        <template v-if="canUpdate">
          <label class="flex items-center gap-2"><input :data-testid="`mcp-pending-${tool.name}`" type="checkbox" :checked="selectedPending[tool.name] ?? false" :disabled="busy" @change="selectedPending[tool.name] = ($event.target as HTMLInputElement).checked">{{ t('projects.settings.mcp.approveTool') }}</label>
          <label class="flex items-center gap-2"><input :data-testid="`mcp-readonly-${tool.name}`" type="checkbox" :checked="readOnly[tool.name] ?? false" :disabled="busy" @change="readOnly[tool.name] = ($event.target as HTMLInputElement).checked">{{ t('projects.settings.mcp.readOnly') }}</label>
        </template>
      </div>
      <div v-for="(schemaHash, name) in server.approvedTools" :key="`approved-${name}`" class="rounded border border-border p-3 space-y-2">
        <p class="font-medium">{{ name }}</p>
        <template v-if="canUpdate">
          <label class="flex items-center gap-2"><input :data-testid="`mcp-approved-${name}`" type="checkbox" :checked="selectedApproved[name] ?? true" :disabled="busy" @change="selectedApproved[name] = ($event.target as HTMLInputElement).checked">{{ t('projects.settings.mcp.approvedTool') }}</label>
          <label class="flex items-center gap-2"><input :data-testid="`mcp-readonly-${name}`" type="checkbox" :checked="readOnly[name] ?? false" :disabled="busy" @change="readOnly[name] = ($event.target as HTMLInputElement).checked">{{ t('projects.settings.mcp.readOnly') }}</label>
        </template>
        <span v-else class="text-sm text-muted-foreground">{{ schemaHash }}</span>
      </div>
      <form v-if="canUpdate" data-testid="mcp-tools-form" @submit.prevent="save">
        <button type="submit" data-testid="mcp-tools-save" :disabled="busy">{{ t('projects.settings.mcp.saveTools') }}</button>
      </form>
    </template>
  </div>
</template>
