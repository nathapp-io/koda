<script setup lang="ts">
import { ref, watch } from 'vue'
import { z } from 'zod'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import SettingsMcpPendingTools from './SettingsMcpPendingTools.vue'

const props = defineProps<{ slug: string }>()
const { $api } = useApi()
const { t } = useI18n()
const toast = useAppToast()
const { permissions } = useProjectPermissions(props.slug)
const can = (key: string) => permissions.value.has(key)
const { confirm } = useConfirm()
interface McpServer { serverId: string; transport?: 'http' | 'sse'; url: string; headers: Record<string,string>; tokenHeader: string | null; tokenScheme: string | null; authKind?: 'static' | 'oauth'; oauthGrant?: 'authorization_code' | 'client_credentials' | null; oauthClientId?: string | null; oauthScope?: string | null; oauthIssuer?: string | null; oauthStatus?: { state: 'connected' | 'sign_in_required' | 'not_connected'; connectedByName: string | null; connectedAt: string | null; lastError: string | null } | null; allowedTools: string[] | null; timeoutMs: number; enabled: boolean; instructions: string | null; approvedTools: Record<string,string>; readOnlyTools: string[]; pendingTools: Array<{ name: string; reason: string; schemaHash: string; description: string; at: string }>; updatedAt: string }

/**
 * The two `tokenScheme` values the API accepts (`apps/api/src/projects/mcp/project-mcp.domain.ts`). The selector
 * offers exactly these, so a value the API's `@IsIn` refuses cannot be typed in (review B4).
 */
const TOKEN_SCHEME = z.enum(['bearer', 'raw'])
const TOKEN_SCHEMES = TOKEN_SCHEME.options
type TokenScheme = z.infer<typeof TOKEN_SCHEME>
const DEFAULT_TOKEN_SCHEME: TokenScheme = 'bearer'
/** The selector's value as a wire value: a value the schema does not admit falls back to the default. */
const schemeFrom = (value: string): TokenScheme => TOKEN_SCHEME.catch(DEFAULT_TOKEN_SCHEME).parse(value)

/** The form's own shape: every field is text, a checkbox or the scheme selector; the tool filter is a name list. */
interface McpForm { serverId: string; url: string; transport: 'http' | 'sse'; headers: string; tokenHeader: string; tokenScheme: TokenScheme; authKind: 'static' | 'oauth'; oauthGrant: 'authorization_code' | 'client_credentials'; oauthClientId: string; oauthScope: string; oauthIssuer: string; allTools: boolean; allowedTools: string[]; timeoutMs: string; enabled: boolean; instructions: string }
const emptyForm = (): McpForm => ({ serverId:'', url:'', transport:'http', headers:'{}', tokenHeader:'', tokenScheme:DEFAULT_TOKEN_SCHEME, authKind:'static', oauthGrant:'authorization_code', oauthClientId:'', oauthScope:'', oauthIssuer:'', allTools:true, allowedTools:[], timeoutMs:'30000', enabled:true, instructions:'' })

const servers = ref<McpServer[]>([])
const busy = ref(false)
const error = ref('')
const listError = ref('')
const listLoading = ref(false)
const pending = ref(false)
const editing = ref<string | null>(null)
const form = ref<McpForm>(emptyForm())
/**
 * Whether the person touched the tool filter. A PATCH carries `allowedTools` only when they did (review B3): the
 * control round-trips the server's own names exactly, but an untouched filter is not an edit at all, so a value the
 * API stored keeps its spelling without passing through a form at all.
 */
const toolsEdited = ref(false)
/** The server the form was opened on: a PATCH sends only what the person changed against it. */
const original = ref<McpServer | null>(null)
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
function reset() { form.value = emptyForm(); editing.value = null; original.value = null; error.value = ''; pending.value = false; toolsEdited.value = false }
/**
 * The tool filter as the wire asks for it: `null` when every tool the server lists is offered, the typed names
 * otherwise.
 *
 * The two are different requests, not two spellings of one (review B5): the API reads an absent filter as "every
 * tool", and an empty list as "no tool" — the box tells them apart, so a server can be created unrestricted and an
 * existing empty allowlist round-trips as it is.
 *
 * Each name is one list entry, so a name that carries a comma is one tool, not two (review B3, this round). A blank
 * row is a row the person added and did not fill in: it is not a name and is left out. Nothing else is rewritten —
 * the names are sent exactly as the server states them.
 */
function allowedTools(): string[] | null {
  return form.value.allTools ? null : form.value.allowedTools.filter((name) => name.length > 0)
}
/** One name of the filter changed: the field is now the person's, not the server's. */
function setToolName(index: number, value: string) {
  form.value.allowedTools = form.value.allowedTools.map((name, at) => at === index ? value : name)
  toolsEdited.value = true
}
/** Appends an empty row; the person names it next. */
function addTool() {
  form.value.allowedTools = [...form.value.allowedTools, '']
  toolsEdited.value = true
}
/** Drops one row. */
function removeTool(index: number) {
  form.value.allowedTools = form.value.allowedTools.filter((_, at) => at !== index)
  toolsEdited.value = true
}
/** The "every tool" switch: its two positions are two different filters, so flipping it is an edit. */
function setAllTools(value: boolean) {
  form.value.allTools = value
  toolsEdited.value = true
}
function edit(server: McpServer) {
  original.value = server
  editing.value = server.serverId
  form.value = {
    serverId: server.serverId, url: server.url, transport: server.transport === 'sse' ? 'sse' : 'http', headers: JSON.stringify(server.headers ?? {}),
    tokenHeader: server.tokenHeader ?? '', tokenScheme: server.tokenScheme === 'raw' ? 'raw' : DEFAULT_TOKEN_SCHEME,
    authKind: server.authKind === 'oauth' ? 'oauth' : 'static',
    oauthGrant: server.oauthGrant === 'client_credentials' ? 'client_credentials' : 'authorization_code',
    oauthClientId: server.oauthClientId ?? '', oauthScope: server.oauthScope ?? '', oauthIssuer: server.oauthIssuer ?? '',
    allTools: server.allowedTools === null, allowedTools: [...(server.allowedTools ?? [])],
    timeoutMs: String(server.timeoutMs), enabled: server.enabled, instructions: server.instructions ?? '',
  }
  error.value = ''
  toolsEdited.value = false
}
function headers(): Record<string, string> {
  try { return JSON.parse(form.value.headers) as Record<string,string> } catch { throw new Error(t('projects.settings.mcp.headersInvalid')) }
}
/** The create body: the whole server, with the endpoint defaults spelled out. */
function createBody() {
  return {
    serverId: form.value.serverId,
    url: form.value.url,
    ...(form.value.transport === 'sse' ? { transport: 'sse' } : {}),
    headers: headers(),
    tokenHeader: form.value.authKind === 'oauth' ? null : (form.value.tokenHeader || null),
    tokenScheme: form.value.tokenScheme,
    ...(form.value.authKind === 'oauth' ? {
      authKind: 'oauth', oauthGrant: form.value.oauthGrant,
      ...(form.value.oauthClientId ? { oauthClientId: form.value.oauthClientId } : {}),
      ...(form.value.oauthScope ? { oauthScope: form.value.oauthScope } : {}),
      ...(form.value.oauthGrant === 'client_credentials' && form.value.oauthIssuer ? { oauthIssuer: form.value.oauthIssuer } : {}),
    } : {}),
    allowedTools: allowedTools(),
    timeoutMs: Number(form.value.timeoutMs),
    enabled: form.value.enabled,
    instructions: form.value.instructions || null,
  }
}
/**
 * The patch body: only the fields the person changed, and never `serverId` — the API refuses a PATCH that names it,
 * even with the value the server already has (review B3).
 *
 * An untouched tool filter is left out entirely (review B3, this round): the names are sent only when the person
 * changed the filter, so a server stored with an intentionally empty allowlist keeps it, and a stored name that
 * reads unusually through any control never round-trips through one.
 */
function patchBody(server: McpServer) {
  const patch: Record<string, unknown> = {}
  const nextHeaders = headers()
  if (form.value.url !== server.url) patch.url = form.value.url
  if (!sameHeaders(nextHeaders, server.headers ?? {})) patch.headers = nextHeaders
  const currentAuthKind = server.authKind === 'oauth' ? 'oauth' : 'static'
  const nextAuthKind = form.value.authKind
  if (nextAuthKind !== currentAuthKind) patch.authKind = nextAuthKind
  if (nextAuthKind === 'oauth') {
    // The token header is gone: an OAuth server proves itself with its access token (branch review B5).
    if (nextAuthKind !== currentAuthKind) patch.tokenHeader = null
    // A static server stores no grant, so its stored `null` is not the value the selector shows. Entering OAuth
    // must name the grant that was chosen even when it is the default, or the PATCH would switch to OAuth with
    // an effective grant of `null` — which the API refuses (branch review B5).
    if (nextAuthKind !== currentAuthKind || form.value.oauthGrant !== (server.oauthGrant ?? 'authorization_code')) patch.oauthGrant = form.value.oauthGrant
    if ((form.value.oauthClientId || null) !== (server.oauthClientId ?? null)) patch.oauthClientId = form.value.oauthClientId || null
    if ((form.value.oauthScope || null) !== (server.oauthScope ?? null)) patch.oauthScope = form.value.oauthScope || null
    if (form.value.oauthGrant === 'authorization_code' && (server.oauthGrant === 'client_credentials' || form.value.oauthIssuer !== (server.oauthIssuer ?? ''))) patch.oauthIssuer = null
    else if ((form.value.oauthIssuer || null) !== (server.oauthIssuer ?? null)) patch.oauthIssuer = form.value.oauthIssuer || null
  } else if (nextAuthKind !== currentAuthKind || (form.value.tokenHeader || null) !== (server.tokenHeader ?? null)) {
    // A static server's header is part of its endpoint, so an edit to it is a change like any other — including
    // clearing it. It used to be sent only on a change of authentication kind, which silently dropped the edit
    // (branch review B6).
    patch.tokenHeader = form.value.tokenHeader || null
  }
  if (form.value.transport !== (server.transport === 'sse' ? 'sse' : 'http')) patch.transport = form.value.transport
  if (form.value.tokenScheme !== (server.tokenScheme === 'raw' ? 'raw' : DEFAULT_TOKEN_SCHEME)) patch.tokenScheme = form.value.tokenScheme
  if (toolsEdited.value) patch.allowedTools = allowedTools()
  if (Number(form.value.timeoutMs) !== server.timeoutMs) patch.timeoutMs = Number(form.value.timeoutMs)
  if (form.value.enabled !== server.enabled) patch.enabled = form.value.enabled
  if ((form.value.instructions || null) !== server.instructions) patch.instructions = form.value.instructions || null
  return patch
}
/** Whether two header sets are the same, whatever their key order or prototype. */
function sameHeaders(next: Record<string,string>, current: Record<string,string>): boolean {
  const keys = Object.keys(next)
  return keys.length === Object.keys(current).length && keys.every(key => Object.hasOwn(current, key) && current[key] === next[key])
}
async function save() {
  error.value = ''; pending.value = false
  if (form.value.authKind === 'oauth' && form.value.oauthGrant === 'client_credentials') {
    if (!form.value.oauthIssuer) { error.value = t('projects.settings.mcp.oauth.issuerRequired'); return }
    if (!form.value.oauthClientId) { error.value = t('projects.settings.mcp.oauth.clientIdRequired'); return }
  }
  busy.value = true
  try {
    const result = editing.value && original.value
      ? await $api.patch(apiPath`/projects/${props.slug}/mcp-servers/${editing.value}`, patchBody(original.value))
      : await $api.post(apiPath`/projects/${props.slug}/mcp-servers`, createBody())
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

/**
 * Where the browser may be sent after Connect: the answered `authorizationUrl`, but only when it is a
 * real http(s) URL.
 *
 * The check parses the answer instead of matching a prefix, so `javascript:alert(1)`, `https:/x`
 * without a host, and a value that is not a string at all all fail the same way — nothing is
 * navigated to and the caller shows the generic connect error. The API refuses a non-`https:`
 * `authorizationUrl` itself (US-008), so this is the second line of the same rule on the client: a
 * web page is the one place a `javascript:` URL would actually run.
 */
function signInTarget(authorizationUrl: unknown): string | null {
  if (typeof authorizationUrl !== 'string') return null
  try {
    const { protocol } = new URL(authorizationUrl)
    return protocol === 'https:' || protocol === 'http:' ? authorizationUrl : null
  } catch {
    return null
  }
}

/**
 * Connect (and Reconnect, which is the same action): begin a sign-in and follow it.
 *
 * A refusal is the API's own message (`extractApiError` — a missing key, an unset `WEB_PUBLIC_URL`,
 * a discovery failure) shown as a toast, because the row's buttons may be far from the form's error
 * line. An answer that is not a usable URL is not a refusal of a request, so it gets the generic
 * connect message instead. Nothing is navigated to in either case.
 *
 * This is not approval-gated: `project.mcp.connect` is not approvable (spec, Out of Scope), so the
 * answer carries an `authorizationUrl` rather than an approval request.
 */
async function connect(server: McpServer) {
  busy.value = true
  try {
    const answer = await $api.post<{ authorizationUrl?: unknown }>(apiPath`/projects/${props.slug}/mcp-servers/${server.serverId}/oauth/connect`)
    const target = signInTarget(answer?.authorizationUrl)
    if (!target) { toast.error(t('projects.settings.mcp.oauth.connectFailed')); return }
    window.location.assign(target)
  } catch (err) { toast.error(extractApiError(err)) }
  finally { busy.value = false }
}

/**
 * Disconnect: confirm, delete koda's own copy of the sign-in and reload the list so the badge and the
 * buttons follow the new state.
 *
 * The confirmation reuses the button's own label, and the copy states the consequence (koda forgets
 * the tokens; the authorization server keeps its grant — Disconnect does not revoke it). A refusal
 * lands on the card's error line like the sibling Delete configuration action's does.
 */
async function disconnect(server: McpServer) {
  const ok = await confirm({
    title: t('projects.settings.mcp.oauth.disconnectConfirm', { serverId: server.serverId }),
    body: t('projects.settings.mcp.oauth.disconnectConfirmBody'),
    confirmLabel: t('projects.settings.mcp.oauth.disconnect'),
    destructive: true,
  })
  if (!ok) return
  error.value = ''; busy.value = true
  try { await $api.delete(apiPath`/projects/${props.slug}/mcp-servers/${server.serverId}/oauth`); await load() }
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
      <p v-if="server.authKind === 'oauth' && server.oauthStatus" data-testid="mcp-oauth-status" role="status">
        {{ server.oauthStatus.state === 'connected' ? t('projects.settings.mcp.oauth.connectedBy', { name: server.oauthStatus.connectedByName ?? '' }) : server.oauthStatus.state === 'sign_in_required' ? t('projects.settings.mcp.oauth.needsSignIn') : t('projects.settings.mcp.oauth.notConnected') }}
      </p>
      <template v-if="server.authKind === 'oauth' && can('project.mcp.connect')">
        <template v-if="server.oauthGrant === 'authorization_code'">
          <button v-if="server.oauthStatus?.state === 'not_connected'" type="button" data-testid="mcp-oauth-connect" :disabled="busy" @click="connect(server)">{{ t('projects.settings.mcp.oauth.connect') }}</button>
          <button v-else type="button" data-testid="mcp-oauth-reconnect" :disabled="busy" @click="connect(server)">{{ t('projects.settings.mcp.oauth.reconnect') }}</button>
        </template>
        <button v-if="server.oauthStatus?.state === 'connected' || server.oauthStatus?.state === 'sign_in_required'" type="button" data-testid="mcp-oauth-disconnect" :disabled="busy" @click="disconnect(server)">{{ t('projects.settings.mcp.oauth.disconnect') }}</button>
      </template>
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
      <label>{{ t('projects.settings.mcp.oauth.authentication') }}<select data-testid="mcp-auth-kind" :value="form.authKind" :disabled="busy" @change="form.authKind = ($event.target as HTMLSelectElement).value === 'oauth' ? 'oauth' : 'static'"><option value="static">{{ t('projects.settings.mcp.oauth.static') }}</option><option value="oauth">{{ t('projects.settings.mcp.oauth.oauth') }}</option></select></label>
      <template v-if="form.authKind === 'oauth'">
        <label>{{ t('projects.settings.mcp.oauth.grant') }}<select data-testid="mcp-oauth-grant" :value="form.oauthGrant" :disabled="busy" @change="form.oauthGrant = ($event.target as HTMLSelectElement).value === 'client_credentials' ? 'client_credentials' : 'authorization_code'"><option value="authorization_code">{{ t('projects.settings.mcp.oauth.authorizationCode') }}</option><option value="client_credentials">{{ t('projects.settings.mcp.oauth.clientCredentials') }}</option></select></label>
        <label>{{ t('projects.settings.mcp.oauth.clientId') }}<input data-testid="mcp-oauth-client-id" :value="form.oauthClientId" :disabled="busy" @input="form.oauthClientId = ($event.target as HTMLInputElement).value"></label>
        <label>{{ t('projects.settings.mcp.oauth.scope') }}<input data-testid="mcp-oauth-scope" :value="form.oauthScope" :disabled="busy" @input="form.oauthScope = ($event.target as HTMLInputElement).value"></label>
        <template v-if="form.oauthGrant === 'client_credentials'">
          <label>{{ t('projects.settings.mcp.oauth.issuer') }}<input data-testid="mcp-oauth-issuer" :value="form.oauthIssuer" :disabled="busy" @input="form.oauthIssuer = ($event.target as HTMLInputElement).value"></label>
          <p class="text-sm text-muted-foreground">{{ t('projects.settings.mcp.oauth.clientSecretHint', { provider: `mcp-${form.serverId || '<serverId>'}` }) }}</p>
        </template>
      </template>
      <label v-if="form.authKind === 'static'">{{ t('projects.settings.mcp.tokenHeader') }}<input data-testid="mcp-token-header" :value="form.tokenHeader" :disabled="busy" @input="form.tokenHeader = ($event.target as HTMLInputElement).value"></label>
      <label>{{ t('projects.settings.mcp.transport') }}<select data-testid="mcp-transport" :value="form.transport" :disabled="busy" @change="form.transport = ($event.target as HTMLSelectElement).value === 'sse' ? 'sse' : 'http'"><option value="http">{{ t('projects.settings.mcp.transportValues.http') }}</option><option value="sse">{{ t('projects.settings.mcp.transportValues.sse') }}</option></select></label>
      <label>{{ t('projects.settings.mcp.tokenScheme') }}<select data-testid="mcp-token-scheme" :value="form.tokenScheme" :disabled="busy" @change="form.tokenScheme = schemeFrom(($event.target as HTMLSelectElement).value)"><option v-for="scheme in TOKEN_SCHEMES" :key="scheme" :value="scheme">{{ t(`projects.settings.mcp.tokenSchemeValues.${scheme}`) }}</option></select></label>
      <label class="flex items-center gap-2"><input data-testid="mcp-all-tools" type="checkbox" :checked="form.allTools" :disabled="busy" @change="setAllTools(($event.target as HTMLInputElement).checked)"><span>{{ t('projects.settings.mcp.offerAllTools') }}</span></label>
      <fieldset class="space-y-2">
        <legend>{{ t('projects.settings.mcp.allowedTools') }}</legend>
        <div v-for="(toolName, index) in form.allowedTools" :key="index" class="flex items-center gap-2">
          <input data-testid="mcp-tool-name" :data-index="String(index)" :value="toolName" :disabled="busy || form.allTools" @input="setToolName(index, ($event.target as HTMLInputElement).value)">
          <button type="button" data-testid="mcp-tool-remove" :data-index="String(index)" :disabled="busy || form.allTools" @click="removeTool(index)">{{ t('projects.settings.mcp.removeTool') }}</button>
        </div>
        <button type="button" data-testid="mcp-tool-add" :disabled="busy || form.allTools" @click="addTool">{{ t('projects.settings.mcp.addTool') }}</button>
        <span class="text-xs text-muted-foreground">{{ t('projects.settings.mcp.allowedToolsHint') }}</span>
      </fieldset>
      <label>{{ t('projects.settings.mcp.timeoutMs') }}<input v-model="form.timeoutMs" type="number" :disabled="busy"></label>
      <label>{{ t('projects.settings.mcp.enabled') }}<input v-model="form.enabled" type="checkbox" :disabled="busy"></label>
      <label>{{ t('projects.settings.mcp.instructions') }}<textarea v-model="form.instructions" :disabled="busy" /></label>
      <p v-if="error" role="alert">{{ error }}</p>
      <button type="submit" data-testid="mcp-submit" :disabled="busy">{{ editing ? t('projects.settings.mcp.save') : t('projects.settings.mcp.add') }}</button>
      <button v-if="editing" type="button" @click="reset">{{ t('common.cancel') }}</button>
    </form>
  </section>
</template>
