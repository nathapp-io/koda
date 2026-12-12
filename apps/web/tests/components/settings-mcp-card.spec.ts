import { describe, test, expect, jest, afterEach, beforeEach } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { toastRecorder } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import * as confirmModule from '../../composables/useConfirm'
import { FORM_FIELD_CLASS } from '../../lib/form-control'

const file = webFile('components', 'SettingsMcpCard.vue')
const get = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => [])
const post = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
const patch = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
const del = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
let permissions = new Set(['project.update', 'project.credential.read', 'project.mcp.connect'])
let confirm = jest.fn(async () => true)
/** What the card told the person through `useAppToast` (US-022 shows refusals and connect failures there). */
const toasts = toastRecorder()
const server = { serverId: 'docs', url: 'https://mcp.example.com/mcp', headers: {}, tokenHeader: 'Authorization', tokenScheme: 'bearer', allowedTools: null as string[] | null, timeoutMs: 30000, enabled: true, instructions: null as string | null, approvedTools: {} as Record<string,string>, readOnlyTools: [] as string[], pendingTools: [], updatedAt: '' }
function mount(slug = 'web') {
  return mountSfc(file, { props: { slug }, components: { NuxtLink: { props: ['to'], template: '<a :to="to"><slot /></a>' } }, alias: { '~/composables/useApi': apiModule, '~/composables/useConfirm': confirmModule }, globals: {
    useApi: () => ({ $api: { get, post, patch, delete: del } }), useI18n: () => ({ t: (key: string, params?: Record<string,string>) => key === 'projects.settings.mcp.oauth.connectedBy' ? `${key} ${params?.name}` : ['projects.settings.mcp.tokenMissing','projects.settings.mcp.oauth.clientSecretHint'].includes(key) ? `${key} ${params?.provider}` : key }),
    useProjectPermissions: () => ({ permissions: { value: { has: (key: string) => permissions.has(key) } } }),
    useConfirm: () => ({ confirm }),
    useAppToast: () => toasts,
  } })
}
const tick = async () => { await nextTick(); await Promise.resolve(); await nextTick() }
const input = async (app: ReturnType<typeof mount>, id: string, value: string) => { const n=app.one(`[data-testid="${id}"]`); (n?.props.onInput as (e: {target:{value:string}})=>void)({target:{value}}); await nextTick() }
const select = async (app: ReturnType<typeof mount>, id: string, value: string) => { const n=app.one(`[data-testid="${id}"]`); (n?.props.onChange as (e: {target:{value:string}})=>void)({target:{value}}); await nextTick() }
const toggle = async (app: ReturnType<typeof mount>, id: string, value: boolean) => { const n=app.one(`[data-testid="${id}"]`); (n?.props.onChange as (e: {target:{checked:boolean}})=>void)({target:{checked:value}}); await nextTick() }
/** Appends a name row and types into it: the tool filter is a list of names, one entry each (review B3). */
const addTool = async (app: ReturnType<typeof mount>, name: string) => {
  app.one('[data-testid="mcp-tool-add"]')?.props.onClick?.()
  await nextTick()
  const rows = app.find('[data-testid="mcp-tool-name"]')
  const type = rows[rows.length - 1]?.props.onInput as ((e: {target:{value:string}}) => void) | undefined
  type?.({target:{value:name}})
  await nextTick()
}
const removeTool = async (app: ReturnType<typeof mount>, index: number) => {
  const remove = app.find('[data-testid="mcp-tool-remove"]')[index]?.props.onClick as (() => void) | undefined
  remove?.()
  await nextTick()
}
const submit = async (app: ReturnType<typeof mount>, id: string) => { const n=app.one(`[data-testid="${id}"]`); await (n?.props.onSubmit as (e:{preventDefault:()=>void})=>Promise<void>)({preventDefault:jest.fn()}); await tick() }
afterEach(() => { get.mockReset().mockImplementation(async () => []); post.mockReset().mockImplementation(async () => ({})); patch.mockReset().mockImplementation(async () => ({})); del.mockReset().mockImplementation(async () => ({})); permissions = new Set(['project.update','project.credential.read','project.mcp.connect']); confirm = jest.fn(async () => true); for (const list of [toasts.errors, toasts.successes, toasts.calls]) list.length = 0 })

describe('SettingsMcpCard acceptance', () => {
 test('AC-1: settings page renders MCP card after web card', async () => { const { readFileSync } = await import('node:fs'); const source=readFileSync(webFile('pages','[project]','settings.vue'),'utf8'); expect(source.indexOf('<SettingsMcpCard')).toBeGreaterThan(source.indexOf('<SettingsWebCard')) })
 test('AC-2: lists server ids and URLs from GET', async () => { get.mockResolvedValueOnce([server]); const a=mount(); await tick(); expect(get).toHaveBeenCalledWith('/projects/web/mcp-servers'); expect(a.text()).toContain('docs'); expect(a.text()).toContain(server.url); a.unmount() })
 test('server list failure shows the API error rather than empty state and can retry', async () => { get.mockRejectedValueOnce({data:{message:'Server list unavailable'}}).mockResolvedValueOnce([server]); const a=mount(); await tick(); expect(a.text()).toContain('Server list unavailable'); expect(a.text()).not.toContain('projects.settings.mcp.empty'); a.one('[data-testid="mcp-list-retry"]')?.props.onClick?.(); await tick(); expect(a.text()).toContain('docs'); expect(get.mock.calls.filter(([path]) => path === '/projects/web/mcp-servers')).toHaveLength(2); a.unmount() })
 test('AC-3: add sends id url and token metadata', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await input(a,'mcp-token-header','Authorization'); await select(a,'mcp-token-scheme','raw'); await submit(a,'mcp-add-form'); expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers',{serverId:'docs',url:server.url,headers:{},tokenHeader:'Authorization',tokenScheme:'raw',allowedTools:null,timeoutMs:30000,enabled:true,instructions:null}); a.unmount() })

 test('AC-7: add transport defaults to http with http and sse options', async () => { const a=mount(); const selectNode=a.one('[data-testid="mcp-transport"]'); expect(selectNode?.props.value).toBe('http'); expect(a.find('option').filter(n=>n.props.value === 'http' || n.props.value === 'sse').map(n=>n.props.value)).toEqual(['http','sse']); a.unmount() })
 test('AC-8: create sse includes transport', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await select(a,'mcp-transport','sse'); await submit(a,'mcp-add-form'); expect(post.mock.calls[0]?.[1]).toEqual(expect.objectContaining({transport:'sse'})); a.unmount() })
 test('AC-9: create default omits transport key', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await submit(a,'mcp-add-form'); expect(post.mock.calls[0]?.[1]).not.toHaveProperty('transport'); a.unmount() })
 test('AC-10/11/12: transport initializes from server and sends only changed value', async () => { get.mockResolvedValue([{...server,transport:'sse'}]); const a=mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick(); expect(a.one('[data-testid="mcp-transport"]')?.props.value).toBe('sse'); await submit(a,'mcp-add-form'); expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs',{}); a.unmount() })
 test('AC-10: changed http transport patches sse', async () => { get.mockResolvedValue([{...server,transport:'http'}]); const a=mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick(); await select(a,'mcp-transport','sse'); await submit(a,'mcp-add-form'); expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs',{transport:'sse'}); a.unmount() })

 // Review B4: a default add must carry a tokenScheme the API's @IsIn accepts — 'bearer' or 'raw', never '' or 'Bearer'.
 test('B4: a default add posts tokenScheme bearer, one of the two wire values', async () => {
   const a=mount()
   await input(a,'mcp-server-id','docs')
   await input(a,'mcp-server-url',server.url)
   await submit(a,'mcp-add-form')
   expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers', expect.objectContaining({ tokenScheme:'bearer' }))
   const payload = post.mock.calls[0]?.[1] as Record<string, unknown>
   expect(['bearer','raw']).toContain(payload.tokenScheme)
   a.unmount()
 })

 // Review B5: blank means "every tool the server lists" — absent filter (null) — not an empty allowlist that selects none.
 test('B5: a default add posts allowedTools null rather than an empty list', async () => {
   const a=mount()
   await input(a,'mcp-server-id','docs')
   await input(a,'mcp-server-url',server.url)
   await submit(a,'mcp-add-form')
   expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers', expect.objectContaining({ allowedTools:null }))
   a.unmount()
 })

 test('B5: a typed tool list posts its names', async () => {
   const a=mount()
   await input(a,'mcp-server-id','docs')
   await input(a,'mcp-server-url',server.url)
   await toggle(a,'mcp-all-tools',false)
   await addTool(a,'search')
   await addTool(a,'fetch')
   await submit(a,'mcp-add-form')
   expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers', expect.objectContaining({ allowedTools:['search','fetch'] }))
   a.unmount()
 })

 // Review B3: a tool name is one list entry, never a comma-separated string, so a name the API accepts with a comma
 // in it (['a,b']) is one tool and not two.
 test('B3: a tool name carrying a comma stays one name', async () => {
   const a=mount()
   await input(a,'mcp-server-id','docs')
   await input(a,'mcp-server-url',server.url)
   await toggle(a,'mcp-all-tools',false)
   await addTool(a,'a,b')
   await addTool(a,'search')
   await submit(a,'mcp-add-form')
   expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers', expect.objectContaining({ allowedTools:['a,b','search'] }))
   a.unmount()
 })

 // Review B3: an untouched filter is not sent at all, so a stored allowlist never round-trips through the control
 // when the person changed an unrelated field.
 test('B3: an unrelated edit does not send an untouched tool filter', async () => {
   get.mockResolvedValue([{ ...server, allowedTools: ['a,b'] }])
   const a=mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   expect(a.one('[data-testid="mcp-tool-name"]')?.props.value).toBe('a,b')
   await input(a,'mcp-server-url','https://changed.example/mcp')
   await submit(a,'mcp-add-form')
   const [, payload] = patch.mock.calls[0] as [string, Record<string, unknown>]
   expect(payload).toEqual({ url:'https://changed.example/mcp' })
   a.unmount()
 })

 test('adding a tool preserves a stored single-space name and skips empty rows', async () => {
   get.mockResolvedValueOnce([{ ...server, allowedTools: [' '] }])
   const a = mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await addTool(a, 'search')
   await addTool(a, '')
   await submit(a, 'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs', { allowedTools: [' ', 'search'] })
   a.unmount()
 })

 // Review B3: an edit of the filter sends every name in order, still one entry each.
 test('B3: an edited filter sends its names unchanged', async () => {
   get.mockResolvedValue([{ ...server, allowedTools: ['a,b','fetch'] }])
   const a=mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await removeTool(a,1)
   await submit(a,'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs',{ allowedTools:['a,b'] })
   a.unmount()
 })

 // Review B5: the box says which of the two the API accepts — "every tool" (null) or "these names" (a list, which
 // may be empty). Unchecking it on a server that offers everything is an explicit "offer none".
 test('B5: unchecking every-tool with no names posts an empty allowlist', async () => {
   const a=mount()
   await input(a,'mcp-server-id','docs')
   await input(a,'mcp-server-url',server.url)
   await toggle(a,'mcp-all-tools',false)
   await submit(a,'mcp-add-form')
   expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers', expect.objectContaining({ allowedTools:[] }))
   a.unmount()
 })

 // Review B5: a server stored with an intentionally empty allowlist keeps it when the field is not touched.
 test('B5: an untouched empty allowlist is not rewritten to null on edit', async () => {
   get.mockResolvedValue([{ ...server, allowedTools: [], tokenScheme: 'raw' }])
   const a=mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   expect(a.one('[data-testid="mcp-all-tools"]')?.props.checked).toBe(false)
   expect(a.find('[data-testid="mcp-tool-name"]')).toHaveLength(0)
   await input(a,'mcp-server-url','https://changed.example/mcp')
   await submit(a,'mcp-add-form')
   const [, payload] = patch.mock.calls[0] as [string, Record<string, unknown>]
   expect(payload).toEqual({ url:'https://changed.example/mcp' })
   a.unmount()
 })

 test('B5: an unrestricted server round-trips its checked box on edit', async () => {
   get.mockResolvedValue([server])
   const a=mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   expect(a.one('[data-testid="mcp-all-tools"]')?.props.checked).toBe(true)
   await submit(a,'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs',{})
   a.unmount()
 })

 test('AC-4: without update permission controls are absent', async () => { permissions=new Set(); const a=mount(); get.mockResolvedValueOnce([server]); await tick(); expect(a.one('[data-testid="mcp-add-form"]')).toBeUndefined(); expect(a.one('[data-testid="mcp-edit"]')).toBeUndefined(); expect(a.one('[data-testid="mcp-remove"]')).toBeUndefined(); a.unmount() })

 // Review B3: a PATCH carries the changed, mutable fields only — the API refuses a body that names serverId at all.
 test('AC-5: edit PATCH sends only the changed server field, never serverId', async () => {
   get.mockResolvedValue([server])
   const a=mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await input(a,'mcp-server-url','https://changed.example/mcp')
   await submit(a,'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs',{ url:'https://changed.example/mcp' })
   a.unmount()
 })

 test('AC-5: an edit that changes nothing posts an empty patch', async () => {
   get.mockResolvedValue([server])
   const a=mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await submit(a,'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs',{})
   a.unmount()
 })

 test('AC-5: an edit of the token scheme posts that field and the reselected value', async () => {
   get.mockResolvedValue([server])
   const a=mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await select(a,'mcp-token-scheme','raw')
   await submit(a,'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs',{ tokenScheme:'raw' })
   a.unmount()
 })

 test('AC-6: confirmed removal DELETEs server', async () => { get.mockResolvedValue([server]); const a=mount(); await tick(); a.one('[data-testid="mcp-remove"]')?.props.onClick?.(); await tick(); expect(confirm).toHaveBeenCalled(); expect(del).toHaveBeenCalledWith('/projects/web/mcp-servers/docs'); a.unmount() })
 test('AC-7: token status requested when credential read held', async () => { get.mockResolvedValue([server]); const a=mount(); await tick(); expect(get).toHaveBeenCalledWith('/projects/web/provider-credentials/status/mcp-docs'); a.unmount() })
 test('AC-8: missing status names mcp-docs', async () => { get.mockImplementation(async (path: unknown) => String(path).includes('/status/') ? {status:'missing'} : [server]); const a=mount(); await tick(); expect(a.text()).toContain('projects.settings.mcp.tokenMissing mcp-docs'); a.unmount() })
 test('AC-8: missing token links to Keys & tokens for the project slug', async () => { get.mockImplementation(async (path: unknown) => String(path).includes('/status/') ? {status:'missing'} : [server]); const a=mount('acme'); await tick(); expect(a.one('[data-testid="mcp-token-link"]')?.props.to).toBe('/acme/settings?tab=provider-keys'); a.unmount() })
 test('AC-9: mcp-token-link renders the addToken translation key', async () => { get.mockImplementation(async (path: unknown) => String(path).includes('/status/') ? {status:'missing'} : [server]); const a=mount('acme'); await tick(); expect(a.text()).toContain('projects.settings.mcp.addToken'); a.unmount() })
 test('AC-10: available token does not render the add-token link', async () => { get.mockImplementation(async (path: unknown) => String(path).includes('/status/') ? {status:'available'} : [server]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-token-link"]')).toBeUndefined(); a.unmount() })
 test('AC-9: 202 add result displays the pending approval notice', async () => { post.mockResolvedValue({id:'approval-1',permissionKey:'project.update',status:'pending'}); const a=mount(); await submit(a,'mcp-add-form'); expect(a.text()).toContain('projects.settings.mcp.pendingApproval'); a.unmount() })
 test('AC-9: 202 edit result displays the pending approval notice', async () => { get.mockResolvedValue([server]); patch.mockResolvedValue({id:'approval-1',permissionKey:'project.update',status:'pending'}); const a=mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick(); await submit(a,'mcp-add-form'); expect(a.text()).toContain('projects.settings.mcp.pendingApproval'); a.unmount() })
 test('AC-9: 202 remove result displays the pending approval notice', async () => { get.mockResolvedValue([server]); del.mockResolvedValue({id:'approval-1',permissionKey:'project.update',status:'pending'}); const a=mount(); await tick(); a.one('[data-testid="mcp-remove"]')?.props.onClick?.(); await tick(); expect(a.text()).toContain('projects.settings.mcp.pendingApproval'); a.unmount() })
 test('AC-10: 400 error appears beside form and retains values', async () => { post.mockRejectedValue({data:{message:'Bad MCP URL'}}); const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await submit(a,'mcp-add-form'); expect(a.text()).toContain('Bad MCP URL'); expect(a.one('[data-testid="mcp-server-url"]')?.props.value).toBe(server.url); a.unmount() })

 test('US-020 AC-1: new server authentication defaults to static', () => { const a=mount(); expect(a.one('[data-testid="mcp-auth-kind"]')?.props.value).toBe('static'); a.unmount() })
 test('US-020 AC-2/3/4: OAuth selection exposes grant/client id and hides token header', async () => { const a=mount(); await select(a,'mcp-auth-kind','oauth'); expect(a.one('[data-testid="mcp-oauth-grant"]')).toBeDefined(); expect(a.one('[data-testid="mcp-oauth-client-id"]')).toBeDefined(); expect(a.one('[data-testid="mcp-token-header"]')).toBeUndefined(); a.unmount() })
 test('US-020 AC-5/6: client credentials expose issuer and vault secret hint', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await select(a,'mcp-auth-kind','oauth'); await select(a,'mcp-oauth-grant','client_credentials'); expect(a.one('[data-testid="mcp-oauth-issuer"]')).toBeDefined(); expect(a.text()).toContain('mcp-docs'); a.unmount() })
 test('US-020 AC-7: authorization code does not expose issuer', async () => { const a=mount(); await select(a,'mcp-auth-kind','oauth'); await select(a,'mcp-oauth-grant','authorization_code'); expect(a.one('[data-testid="mcp-oauth-issuer"]')).toBeUndefined(); a.unmount() })
 test('US-020 AC-8: new static create keeps the old request body without authKind', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await submit(a,'mcp-add-form'); expect(post.mock.calls[0]?.[1]).not.toHaveProperty('authKind'); a.unmount() })
 test('US-020 AC-9: OAuth create sends grant, client id and null token header', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await select(a,'mcp-auth-kind','oauth'); await select(a,'mcp-oauth-grant','authorization_code'); await input(a,'mcp-oauth-client-id','c1'); await submit(a,'mcp-add-form'); expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers', expect.objectContaining({authKind:'oauth',oauthGrant:'authorization_code',oauthClientId:'c1',tokenHeader:null})); expect(post.mock.calls[0]?.[1]).not.toHaveProperty('oauthScope'); a.unmount() })
 test('US-020 AC-10: emptying OAuth scope sends null in PATCH', async () => { get.mockResolvedValue([{...server,authKind:'oauth',oauthGrant:'authorization_code',oauthClientId:'c1',oauthScope:'read',oauthIssuer:null,tokenHeader:null}]); const a=mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick(); await input(a,'mcp-oauth-scope',''); await submit(a,'mcp-add-form'); expect(patch.mock.calls[0]?.[1]).toEqual({oauthScope:null}); a.unmount() })
 test('US-020 AC-11: switching existing OAuth server to static sends null token header', async () => { get.mockResolvedValue([{...server,authKind:'oauth',oauthGrant:'authorization_code',oauthClientId:'c1',oauthScope:null,oauthIssuer:null,tokenHeader:null}]); const a=mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick(); await select(a,'mcp-auth-kind','static'); await submit(a,'mcp-add-form'); expect(patch.mock.calls[0]?.[1]).toEqual({authKind:'static',tokenHeader:null}); a.unmount() })
 test('US-020 clears the stored issuer when switching a client-credentials server to authorization code', async () => { get.mockResolvedValue([{...server,authKind:'oauth',oauthGrant:'client_credentials',oauthClientId:'c1',oauthScope:null,oauthIssuer:'https://issuer.example',tokenHeader:null}]); const a=mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick(); await select(a,'mcp-oauth-grant','authorization_code'); await submit(a,'mcp-add-form'); expect(patch.mock.calls[0]?.[1]).toEqual({oauthGrant:'authorization_code',oauthIssuer:null}); a.unmount() })
 test('US-020 AC-12/13: missing client-credentials issuer shows validation and sends no request', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await select(a,'mcp-auth-kind','oauth'); await select(a,'mcp-oauth-grant','client_credentials'); await input(a,'mcp-oauth-client-id','c1'); await submit(a,'mcp-add-form'); expect(a.text()).toContain('projects.settings.mcp.oauth.issuerRequired'); expect(post).not.toHaveBeenCalled(); a.unmount() })
 test('US-020 AC-14: missing client id shows validation', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await select(a,'mcp-auth-kind','oauth'); await select(a,'mcp-oauth-grant','client_credentials'); await input(a,'mcp-oauth-issuer','https://issuer.example'); await submit(a,'mcp-add-form'); expect(a.text()).toContain('projects.settings.mcp.oauth.clientIdRequired'); expect(post).not.toHaveBeenCalled(); a.unmount() })
 test('US-020 AC-15: editing OAuth server fills client id', async () => { get.mockResolvedValue([{...server,authKind:'oauth',oauthGrant:'authorization_code',oauthClientId:'c1',oauthScope:null,oauthIssuer:null,tokenHeader:null}]); const a=mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick(); expect(a.one('[data-testid="mcp-oauth-client-id"]')?.props.value).toBe('c1'); a.unmount() })

 // Branch review B5: a static server stores no grant (`oauthGrant: null`), so comparing the selector's value with
 // the stored one treats the default as unchanged. Entering OAuth must name the grant even when it is the
 // default — the API refuses `authKind: 'oauth'` with an effective `oauthGrant` of null.
 test('B5: switching a static server to the default grant sends oauthGrant with the new authKind', async () => {
   get.mockResolvedValue([{ ...server, authKind: 'static', oauthGrant: null, tokenHeader: 'Authorization' }])
   const a = mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await select(a, 'mcp-auth-kind', 'oauth')
   await submit(a, 'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs', {
     authKind: 'oauth',
     oauthGrant: 'authorization_code',
     tokenHeader: null,
   })
   a.unmount()
 })

 test('B5: an OAuth server whose grant is unchanged does not resend it', async () => {
   get.mockResolvedValue([{ ...server, authKind: 'oauth', oauthGrant: 'authorization_code', oauthClientId: 'c1', oauthScope: null, oauthIssuer: null, tokenHeader: null }])
   const a = mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await input(a, 'mcp-oauth-scope', 'read')
   await submit(a, 'mcp-add-form')
   const [, payload] = patch.mock.calls[0] as [string, Record<string, unknown>]
   expect(payload).toEqual({ oauthScope: 'read' })
   a.unmount()
 })

 // Branch review B6: a static server's token header is part of its endpoint. Editing it while staying static used
 // to send an empty PATCH, so the edit was silently discarded; clearing it is an edit too.
 test('B6: editing a static server\'s token header sends the new header', async () => {
   get.mockResolvedValue([{ ...server, authKind: 'static', tokenHeader: 'Authorization' }])
   const a = mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await input(a, 'mcp-token-header', 'X-Token')
   await submit(a, 'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs', { tokenHeader: 'X-Token' })
   a.unmount()
 })

 test('B6: clearing a static server\'s token header sends null', async () => {
   get.mockResolvedValue([{ ...server, authKind: 'static', tokenHeader: 'Authorization' }])
   const a = mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await input(a, 'mcp-token-header', '')
   await submit(a, 'mcp-add-form')
   expect(patch).toHaveBeenCalledWith('/projects/web/mcp-servers/docs', { tokenHeader: null })
   a.unmount()
 })

 test('B6: an untouched static header sends no tokenHeader key', async () => {
   get.mockResolvedValue([{ ...server, authKind: 'static', tokenHeader: 'Authorization' }])
   const a = mount()
   await tick()
   a.one('[data-testid="mcp-edit"]')?.props.onClick?.()
   await nextTick()
   await input(a, 'mcp-server-url', 'https://changed.example/mcp')
   await submit(a, 'mcp-add-form')
   const [, payload] = patch.mock.calls[0] as [string, Record<string, unknown>]
   expect(payload).toEqual({ url: 'https://changed.example/mcp' })
   a.unmount()
 })

 const oauthServer = (state: 'connected' | 'sign_in_required' | 'not_connected', grant: 'authorization_code' | 'client_credentials' = 'authorization_code') => ({ ...server, tokenHeader: null, authKind: 'oauth', oauthGrant: grant, oauthStatus: { state, connectedByName: state === 'connected' ? 'Ada' : null, connectedAt: null, lastError: null } })
 test('US-021 AC-1: connected badge names the person', async () => { get.mockResolvedValue([oauthServer('connected')]); const a=mount(); await tick(); expect(a.text()).toContain('projects.settings.mcp.oauth.connectedBy Ada'); a.unmount() })
 test('US-021 AC-2: sign-in-required badge uses needs-sign-in message', async () => { get.mockResolvedValue([oauthServer('sign_in_required')]); const a=mount(); await tick(); expect(a.text()).toContain('projects.settings.mcp.oauth.needsSignIn'); a.unmount() })
 test('US-021 AC-3: not-connected badge uses not-connected message', async () => { get.mockResolvedValue([oauthServer('not_connected')]); const a=mount(); await tick(); expect(a.text()).toContain('projects.settings.mcp.oauth.notConnected'); a.unmount() })
 test('US-021 AC-4: static server has no OAuth badge', async () => { get.mockResolvedValue([oauthServer('connected')]); const oauth=mount(); await tick(); expect(oauth.one('[data-testid="mcp-oauth-status"]')).toBeDefined(); oauth.unmount(); get.mockResolvedValue([{...server,authKind:'static',oauthStatus:null}]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-status"]')).toBeUndefined(); a.unmount() })
 test('US-021 AC-5: authorization-code not connected has Connect', async () => { get.mockResolvedValue([oauthServer('not_connected')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-connect"]')).toBeDefined(); a.unmount() })
 test('US-021 AC-6: authorization-code sign-in-required has Reconnect', async () => { get.mockResolvedValue([oauthServer('sign_in_required')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-reconnect"]')).toBeDefined(); a.unmount() })
 test('US-021 AC-7: authorization-code connected has Reconnect', async () => { get.mockResolvedValue([oauthServer('connected')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-reconnect"]')).toBeDefined(); a.unmount() })
 test('US-021 AC-8: client-credentials has neither Connect nor Reconnect', async () => { get.mockResolvedValue([oauthServer('not_connected','client_credentials')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-status"]')).toBeDefined(); expect(a.one('[data-testid="mcp-oauth-connect"]')).toBeUndefined(); expect(a.one('[data-testid="mcp-oauth-reconnect"]')).toBeUndefined(); a.unmount() })
 test('US-021 AC-9: connected server has Disconnect', async () => { get.mockResolvedValue([oauthServer('connected')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-disconnect"]')).toBeDefined(); a.unmount() })
 test('US-021 AC-10: not-connected server has no Disconnect', async () => { get.mockResolvedValue([oauthServer('not_connected')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-status"]')).toBeDefined(); expect(a.one('[data-testid="mcp-oauth-disconnect"]')).toBeUndefined(); a.unmount() })
 test('US-021 AC-11: missing connect permission hides Reconnect independently of update', async () => { get.mockResolvedValue([oauthServer('connected')]); const allowed=mount(); await tick(); expect(allowed.one('[data-testid="mcp-oauth-reconnect"]')).toBeDefined(); allowed.unmount(); permissions=new Set(['project.update']); const denied=mount(); await tick(); expect(denied.one('[data-testid="mcp-oauth-reconnect"]')).toBeUndefined(); denied.unmount() })
 test('US-021 AC-12: missing connect permission hides Disconnect independently of update', async () => { get.mockResolvedValue([oauthServer('connected')]); const allowed=mount(); await tick(); expect(allowed.one('[data-testid="mcp-oauth-disconnect"]')).toBeDefined(); allowed.unmount(); permissions=new Set(['project.update']); const denied=mount(); await tick(); expect(denied.one('[data-testid="mcp-oauth-disconnect"]')).toBeUndefined(); denied.unmount() })

 // Branch review B7: US-021 asks for Disconnect whenever a session exists, for either grant — `sign_in_required`
 // is a session too (a lapsed one), and a `client_credentials` server's session is exactly what a Disconnect is
 // for (the minted token is koda's own copy). The Connect controls stay interactive-only.
 test('B7: a client_credentials session renders Disconnect and keeps the interactive controls out', async () => { get.mockResolvedValue([oauthServer('connected','client_credentials')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-disconnect"]')).toBeDefined(); expect(a.one('[data-testid="mcp-oauth-connect"]')).toBeUndefined(); expect(a.one('[data-testid="mcp-oauth-reconnect"]')).toBeUndefined(); a.unmount() })
 test('B7: a client_credentials session in sign_in_required renders Disconnect', async () => { get.mockResolvedValue([oauthServer('sign_in_required','client_credentials')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-disconnect"]')).toBeDefined(); expect(a.one('[data-testid="mcp-oauth-reconnect"]')).toBeUndefined(); a.unmount() })
 test('B7: an authorization_code session in sign_in_required renders Disconnect beside Reconnect', async () => { get.mockResolvedValue([oauthServer('sign_in_required')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-disconnect"]')).toBeDefined(); expect(a.one('[data-testid="mcp-oauth-reconnect"]')).toBeDefined(); a.unmount() })
 test('B7: a client_credentials server with no session renders no Disconnect', async () => { get.mockResolvedValue([oauthServer('not_connected','client_credentials')]); const a=mount(); await tick(); expect(a.one('[data-testid="mcp-oauth-disconnect"]')).toBeUndefined(); a.unmount() })
 test('B7: a client_credentials Disconnect deletes the server OAuth state and reloads the list', async () => { const { nextTick } = await import('vue'); get.mockResolvedValue([{...oauthServer('connected','client_credentials')}]); const a=mount(); await tick(); const handler=a.one('[data-testid="mcp-oauth-disconnect"]')?.props.onClick as ()=>Promise<void>; await handler(); await tick(); await nextTick(); expect(del).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/oauth'); expect(get.mock.calls.filter(([path]) => path === '/projects/web/mcp-servers')).toHaveLength(2); a.unmount() })
})

/**
 * US-022 — the row's OAuth actions. Connect posts and then navigates the *document* to the authorization
 * server; Disconnect asks first, deletes and reloads the list. The suite runs without a DOM, so each test
 * supplies the one browser API the card touches (`window.location.assign`) and records every call to it:
 * "never navigates" is then an assertion about the navigation itself, not about a message.
 */
describe('SettingsMcpCard US-005', () => {
  test('AC-3/4/5: add controls use shared styles and associated stacked labels', () => {
    const a = mount()
    for (const id of ['mcp-server-id', 'mcp-server-url', 'mcp-token-header', 'mcp-transport', 'mcp-token-scheme', 'mcp-auth-kind', 'mcp-instructions']) {
      const control = a.one(`[data-testid="${id}"]`)
      expect(control).toBeDefined()
      expect(control?.props.class).toBe(FORM_FIELD_CLASS)
      expect(a.find('label').some(label => label.props.for === control?.props.id)).toBe(true)
    }
    a.unmount()
  })
  test('AC-6: default timeout is 30 seconds and posts 30000ms', async () => {
    const a = mount()
    expect(a.one('[data-testid="mcp-timeout-seconds"]')?.props.value).toBe('30')
    await submit(a, 'mcp-add-form')
    expect(post.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ timeoutMs: 30000 }))
    a.unmount()
  })
  test('AC-7: timeout seconds serialize to milliseconds', async () => {
    const a = mount()
    await input(a, 'mcp-timeout-seconds', '45')
    await submit(a, 'mcp-add-form')
    expect(post.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ timeoutMs: 45000 }))
    a.unmount()
  })
  test('AC-8: unchanged fractional loaded timeout is exempt and omitted from patch', async () => {
    get.mockResolvedValue([{ ...server, timeoutMs: 1500 }])
    const a = mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick()
    expect(a.one('[data-testid="mcp-timeout-seconds"]')?.props.value).toBe('1.5')
    await submit(a, 'mcp-add-form')
    expect(a.text()).not.toContain('projects.settings.mcp.timeoutRange')
    expect(patch.mock.calls[0]?.[1]).not.toHaveProperty('timeoutMs')
    a.unmount()
  })
  test.each(['0', '601', '1.5', '1e2', ''])('AC-9: rejects invalid timeout %j without request', async (value) => {
    const a = mount(); await input(a, 'mcp-timeout-seconds', value); await submit(a, 'mcp-add-form')
    expect(a.text()).toContain('projects.settings.mcp.timeoutRange'); expect(post).not.toHaveBeenCalled(); a.unmount()
  })
  test.each(['0', '601', '1.5', '1e2', ''])('AC-9: rejects changed edit timeout %j without PATCH', async (value) => {
    get.mockResolvedValue([{ ...server, timeoutMs: 30000 }])
    const a = mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick()
    await input(a, 'mcp-timeout-seconds', value); await submit(a, 'mcp-add-form')
    expect(a.text()).toContain('projects.settings.mcp.timeoutRange')
    expect(patch).not.toHaveBeenCalled()
    a.unmount()
  })
  test('AC-10/11/12: header rows serialize, skip blanks and reject case-insensitive duplicates', async () => {
    const a = mount(); a.one('[data-testid="mcp-header-add"]')?.props.onClick?.(); await nextTick()
    await input(a, 'mcp-header-name', ' X-Team '); await input(a, 'mcp-header-value', 'core'); await submit(a, 'mcp-add-form')
    expect(post.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ headers: { 'X-Team': 'core' } }))
    a.unmount()
    const b = mount(); post.mockClear(); b.one('[data-testid="mcp-header-add"]')?.props.onClick?.(); b.one('[data-testid="mcp-header-add"]')?.props.onClick?.(); await nextTick()
    const names = b.find('[data-testid="mcp-header-name"]')
    names[0]?.props.onInput?.({ target: { value: 'X-Team' } }); names[1]?.props.onInput?.({ target: { value: 'x-team' } }); await nextTick(); await submit(b, 'mcp-add-form')
    expect(b.text()).toContain('projects.settings.mcp.headerDuplicate'); expect(post).not.toHaveBeenCalled(); b.unmount()
  })
  test('AC-11: empty or whitespace-only header names are omitted', async () => {
    const a = mount(); a.one('[data-testid="mcp-header-add"]')?.props.onClick?.(); await nextTick()
    await input(a, 'mcp-header-name', '   '); await input(a, 'mcp-header-value', 'ignored'); await submit(a, 'mcp-add-form')
    expect(post.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ headers: {} })); a.unmount()
  })
  test('AC-13/14: edit hydrates headers and removing last row patches an empty object', async () => {
    get.mockResolvedValue([{ ...server, headers: { 'X-Team': 'core' } }])
    const a = mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick()
    expect(a.find('[data-testid="mcp-header-name"]')[0]?.props.value).toBe('X-Team')
    expect(a.find('[data-testid="mcp-header-value"]')[0]?.props.value).toBe('core')
    a.find('[data-testid="mcp-header-remove"]')[0]?.props.onClick?.(); await nextTick(); await submit(a, 'mcp-add-form')
    expect(patch.mock.calls[0]?.[1]).toEqual({ headers: {} }); a.unmount()
  })
  test('AC-15: OAuth client-credentials fields share the group', async () => {
    const a = mount(); await select(a, 'mcp-auth-kind', 'oauth'); await select(a, 'mcp-oauth-grant', 'client_credentials')
    const group = a.one('[data-testid="mcp-oauth-group"]')
    for (const id of ['mcp-oauth-grant', 'mcp-oauth-client-id', 'mcp-oauth-scope', 'mcp-oauth-issuer']) expect(a.find(`[data-testid="${id}"]`, group).length).toBe(1)
    a.unmount()
  })
})

describe('SettingsMcpCard OAuth actions (US-022)', () => {
  const assign = jest.fn<(...args: unknown[]) => void>()
  const scope = globalThis as unknown as Record<string, unknown>
  let previousWindow: unknown

  beforeEach(() => {
    assign.mockReset()
    previousWindow = scope.window
    scope.window = { location: { assign } }
  })
  afterEach(() => {
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
  })

  /** The visible server in one OAuth state, with no static token header (so no credential-status request). */
  const oauthServer = (state: 'connected' | 'sign_in_required' | 'not_connected') => ({
    ...server,
    tokenHeader: null,
    authKind: 'oauth',
    oauthGrant: 'authorization_code',
    oauthStatus: { state, connectedByName: null, connectedAt: null, lastError: null },
  })
  /** The server list, one read per call: how many times the card reloaded it is then countable. */
  const listReads = () => get.mock.calls.filter(([path]) => path === '/projects/web/mcp-servers').length

  /** Runs a row button's handler and lets the async action settle, so the assertions see its effects. */
  async function click(app: ReturnType<typeof mount>, id: string): Promise<void> {
    const handler = app.one(`[data-testid="${id}"]`)?.props.onClick as (() => Promise<void>) | undefined
    expect(handler).toBeInstanceOf(Function)
    await handler?.()
    await tick()
  }

  test('AC-1: Connect posts to the server\'s oauth/connect route', async () => {
    get.mockResolvedValue([oauthServer('not_connected')])
    post.mockResolvedValue({ authorizationUrl: 'https://auth.example.com/a' })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-connect')
    expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/oauth/connect')
    a.unmount()
  })

  test('AC-2: Connect navigates the document to the answered authorization URL', async () => {
    get.mockResolvedValue([oauthServer('not_connected')])
    post.mockResolvedValue({ authorizationUrl: 'https://auth.example.com/a' })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-connect')
    expect(assign).toHaveBeenCalledWith('https://auth.example.com/a')
    a.unmount()
  })

  test('AC-13: a non-http(s) authorization URL is never navigated to', async () => {
    get.mockResolvedValue([oauthServer('not_connected')])
    post.mockResolvedValue({ authorizationUrl: 'javascript:alert(1)' })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-connect')
    expect(assign).not.toHaveBeenCalled()
    a.unmount()
  })

  test('AC-13: an authorization URL that is not a URL at all is never navigated to, and says so', async () => {
    get.mockResolvedValue([oauthServer('not_connected')])
    post.mockResolvedValue({ authorizationUrl: 'not a url' })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-connect')
    expect(assign).not.toHaveBeenCalled()
    // The generic connect error: no `extractApiError` to show, because the request itself succeeded.
    expect(toasts.errors).toEqual(['projects.settings.mcp.oauth.connectFailed'])
    a.unmount()
  })

  test('Reconnect runs the same action as Connect', async () => {
    get.mockResolvedValue([oauthServer('sign_in_required')])
    post.mockResolvedValue({ authorizationUrl: 'https://auth.example.com/a' })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-reconnect')
    expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/oauth/connect')
    expect(assign).toHaveBeenCalledWith('https://auth.example.com/a')
    a.unmount()
  })

  test('AC-3: a refused Connect shows the API error as a toast', async () => {
    get.mockResolvedValue([oauthServer('not_connected')])
    post.mockRejectedValue({ data: { message: 'mcpOAuthBeginFailed' } })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-connect')
    expect(toasts.errors).toEqual(['mcpOAuthBeginFailed'])
    a.unmount()
  })

  test('AC-4: a refused Connect never navigates', async () => {
    get.mockResolvedValue([oauthServer('not_connected')])
    post.mockRejectedValue({ data: { message: 'mcpOAuthBeginFailed' } })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-connect')
    expect(assign).not.toHaveBeenCalled()
    a.unmount()
  })

  test('AC-5/AC-6: an accepted Disconnect deletes the server\'s OAuth state and reloads the list', async () => {
    get.mockResolvedValue([oauthServer('connected')])
    const a = mount()
    await tick()
    expect(listReads()).toBe(1)
    await click(a, 'mcp-oauth-disconnect')
    expect(confirm).toHaveBeenCalled()
    expect(del).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/oauth')
    expect(listReads()).toBe(2)
    a.unmount()
  })

  test('AC-5: the confirm dialog names Disconnect and is destructive', async () => {
    get.mockResolvedValue([oauthServer('connected')])
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-disconnect')
    const [options] = (confirm.mock.calls[0] ?? []) as unknown as [Record<string, unknown>]
    expect(options).toEqual(expect.objectContaining({
      title: 'projects.settings.mcp.oauth.disconnectConfirm',
      body: 'projects.settings.mcp.oauth.disconnectConfirmBody',
      confirmLabel: 'projects.settings.mcp.oauth.disconnect',
      destructive: true,
    }))
    a.unmount()
  })

  test('AC-7: a declined Disconnect sends no request at all', async () => {
    get.mockResolvedValue([oauthServer('connected')])
    confirm = jest.fn(async () => false)
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-disconnect')
    expect(del).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
    expect(listReads()).toBe(1)
    a.unmount()
  })

  test('a refused Disconnect surfaces the API error and keeps the row', async () => {
    get.mockResolvedValue([oauthServer('connected')])
    del.mockRejectedValue({ data: { message: 'projects.mcpServerNotFound' } })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-disconnect')
    expect(a.text()).toContain('projects.mcpServerNotFound')
    a.unmount()
  })

  test('OAuth actions are never approval-gated: a plain answer reloads instead of showing the pending notice', async () => {
    get.mockResolvedValue([oauthServer('connected')])
    post.mockResolvedValue({ authorizationUrl: 'https://auth.example.com/a' })
    const a = mount()
    await tick()
    await click(a, 'mcp-oauth-reconnect')
    expect(a.text()).not.toContain('projects.settings.mcp.pendingApproval')
    a.unmount()
  })
})
