<script setup lang="ts">
import { ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import SettingsMcpPendingTools from './SettingsMcpPendingTools.vue'

const props = defineProps<{ slug: string }>()
const { $api } = useApi()
const { t } = useI18n()
const { permissions } = useProjectPermissions(props.slug)
const can = (key: string) => permissions.value.has(key)
const { confirm } = useConfirm()
interface McpServer { serverId: string; url: string; headers: Record<string,string>; tokenHeader: string | null; tokenScheme: string | null; allowedTools: string[]; timeoutMs: number; enabled: boolean; instructions: string | null; approvedTools: Record<string,string>; readOnlyTools: string[]; pendingTools: Array<{ name: string; reason: string; schemaHash: string; description: string; at: string }>; updatedAt: string }
const servers = ref<McpServer[]>([])
const busy = ref(false)
const error = ref('')
const listError = ref('')
const listLoading = ref(false)
const pending = ref(false)
const editing = ref<string | null>(null)
const form = ref({ serverId: '', url: '', tokenHeader: '', tokenScheme: '', headers: '{}', allowedTools: '', timeoutMs: '30000', enabled: true, instructions: '' })
const statuses = ref<Record<string,string>>({})
async function load() {
  listLoading.value = true
  listError.value = ''
  try { servers.value = await $api.get<McpServer[]>(apiPath`/projects/${props.slug}/mcp-servers`) }
  catch (err) { listError.value = extractApiError(err) }
  finally { listLoading.value = false }
}
watch(() => [servers.value.map(s => s.serverId).join(','), can('project.credential.read')], async () => {
  if (!can('project.credential.read')) return
  await Promise.all(servers.value.filter(s => s.tokenHeader).map(async s => {
    try { const result = await $api.get<{status:string}>(apiPath`/projects/${props.slug}/provider-credentials/status/mcp-${s.serverId}`); statuses.value[s.serverId] = result.status } catch { /* Status is informational. */ }
  }))
}, { immediate: true, deep: true })
watch(() => props.slug, load, { immediate: true })
function reset() { form.value = { serverId:'', url:'', tokenHeader:'', tokenScheme:'', headers:'{}', allowedTools:'', timeoutMs:'30000', enabled:true, instructions:'' }; editing.value = null; error.value = ''; pending.value = false }
function edit(server: McpServer) { editing.value = server.serverId; form.value = { serverId: server.serverId, url:server.url, tokenHeader:server.tokenHeader ?? '', tokenScheme:server.tokenScheme ?? '', headers:JSON.stringify(server.headers ?? {}), allowedTools:(server.allowedTools ?? []).join(', '), timeoutMs:String(server.timeoutMs), enabled:server.enabled, instructions:server.instructions ?? '' }; error.value = '' }
function body() {
  let headers: Record<string,string> = {}
  try { headers = JSON.parse(form.value.headers) as Record<string,string> } catch { throw new Error(t('projects.settings.mcp.headersInvalid')) }
  return { serverId:form.value.serverId, url:form.value.url, headers, tokenHeader:form.value.tokenHeader || null, tokenScheme:form.value.tokenScheme || null, allowedTools:form.value.allowedTools.split(',').map(v=>v.trim()).filter(Boolean), timeoutMs:Number(form.value.timeoutMs), enabled:form.value.enabled, instructions:form.value.instructions || null }
}
async function save() {
  error.value = ''; pending.value = false; busy.value = true
  try {
    const result = editing.value ? await $api.patch(apiPath`/projects/${props.slug}/mcp-servers/${editing.value}`, body()) : await $api.post(apiPath`/projects/${props.slug}/mcp-servers`, body())
    if (pendingApproval(result, 'project.update')) { pending.value = true; return }
    reset(); await load()
  } catch (err) { error.value = extractApiError(err) }
  finally { busy.value = false }
}
async function remove(server: McpServer) {
  if (!await confirm({ title:t('projects.settings.mcp.removeConfirm', { serverId:server.serverId }), body:t('projects.settings.mcp.removeConfirmBody'), destructive:true })) return
  error.value = ''; pending.value = false; busy.value = true
  try { const result = await $api.delete(apiPath`/projects/${props.slug}/mcp-servers/${server.serverId}`); if (pendingApproval(result, 'project.update')) { pending.value = true; return } await load() }
  catch (err) { error.value = extractApiError(err) }
  finally { busy.value = false }
}
</script>

<template>
  <section class="rounded-md border border-border p-6 space-y-4" data-testid="settings-mcp-card">
    <header><h2 class="text-lg font-semibold">{{ t('projects.settings.mcp.title') }}</h2><p class="text-sm text-muted-foreground">{{ t('projects.settings.mcp.description') }}</p></header>
    <p v-if="pending" role="status" data-testid="mcp-pending">{{ t('projects.settings.mcp.pendingApproval') }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <div v-if="listError" class="space-y-2" data-testid="mcp-list-error"><p role="alert">{{ listError }}</p><button type="button" data-testid="mcp-list-retry" :disabled="listLoading" @click="load">{{ t('common.retry') }}</button></div>
    <p v-else-if="servers.length === 0 && !listLoading">{{ t('projects.settings.mcp.empty') }}</p>
    <article v-for="server in servers" :key="server.serverId" class="rounded border border-border p-4 space-y-2">
      <h3>{{ server.serverId }}</h3><p>{{ server.url }}</p>
      <SettingsMcpPendingTools :slug="slug" :server="server" @saved="load" />
      <p v-if="can('project.credential.read') && server.tokenHeader && statuses[server.serverId] === 'missing'" role="status">{{ t('projects.settings.mcp.tokenMissing', { provider:`mcp-${server.serverId}` }) }}</p>
      <p v-else-if="can('project.credential.read') && server.tokenHeader && statuses[server.serverId] === 'available'" role="status">{{ t('projects.settings.mcp.tokenAvailable') }}</p>
      <p v-else-if="can('project.credential.read') && server.tokenHeader && statuses[server.serverId] === 'vault_off'" role="status">{{ t('projects.settings.mcp.vaultOff') }}</p>
      <template v-if="can('project.update')"><button type="button" data-testid="mcp-edit" @click="edit(server)">{{ t('projects.settings.mcp.edit') }}</button><button type="button" data-testid="mcp-remove" :disabled="busy" @click="remove(server)">{{ t('projects.settings.mcp.remove') }}</button></template>
    </article>
    <form v-if="can('project.update')" :key="editing ?? 'new'" data-testid="mcp-add-form" class="space-y-2" @submit.prevent="save">
      <h3>{{ editing ? t('projects.settings.mcp.editTitle') : t('projects.settings.mcp.addTitle') }}</h3>
      <label>{{ t('projects.settings.mcp.serverId') }}<input data-testid="mcp-server-id" :value="form.serverId" :disabled="!!editing || busy" @input="form.serverId = ($event.target as HTMLInputElement).value"></label>
      <label>{{ t('projects.settings.mcp.url') }}<input data-testid="mcp-server-url" :value="form.url" type="url" :disabled="busy" @input="form.url = ($event.target as HTMLInputElement).value"></label>
      <label>{{ t('projects.settings.mcp.headers') }}<textarea v-model="form.headers" :disabled="busy" /></label>
      <label>{{ t('projects.settings.mcp.tokenHeader') }}<input data-testid="mcp-token-header" :value="form.tokenHeader" :disabled="busy" @input="form.tokenHeader = ($event.target as HTMLInputElement).value"></label>
      <label>{{ t('projects.settings.mcp.tokenScheme') }}<input data-testid="mcp-token-scheme" :value="form.tokenScheme" :disabled="busy" @input="form.tokenScheme = ($event.target as HTMLInputElement).value"></label>
      <label>{{ t('projects.settings.mcp.allowedTools') }}<input v-model="form.allowedTools" :disabled="busy"></label>
      <label>{{ t('projects.settings.mcp.timeoutMs') }}<input v-model="form.timeoutMs" type="number" :disabled="busy"></label>
      <label>{{ t('projects.settings.mcp.enabled') }}<input v-model="form.enabled" type="checkbox" :disabled="busy"></label>
      <label>{{ t('projects.settings.mcp.instructions') }}<textarea v-model="form.instructions" :disabled="busy" /></label>
      <p v-if="error" role="alert">{{ error }}</p>
      <button type="submit" data-testid="mcp-submit" :disabled="busy">{{ editing ? t('projects.settings.mcp.save') : t('projects.settings.mcp.add') }}</button>
      <button v-if="editing" type="button" @click="reset">{{ t('common.cancel') }}</button>
    </form>
  </section>
</template>
