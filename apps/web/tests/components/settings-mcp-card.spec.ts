import { describe, test, expect, jest, afterEach } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import * as apiModule from '../../composables/useApi'
import * as confirmModule from '../../composables/useConfirm'

const file = webFile('components', 'SettingsMcpCard.vue')
const get = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => [])
const post = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
const patch = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
const del = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
let permissions = new Set(['project.update', 'project.credential.read'])
let confirm = jest.fn(async () => true)
const server = { serverId: 'docs', url: 'https://mcp.example.com/mcp', headers: {}, tokenHeader: 'Authorization', tokenScheme: 'bearer', allowedTools: null as string[] | null, timeoutMs: 30000, enabled: true, instructions: null as string | null, approvedTools: {} as Record<string,string>, readOnlyTools: [] as string[], pendingTools: [], updatedAt: '' }
function mount() {
  return mountSfc(file, { props: { slug: 'web' }, alias: { '~/composables/useApi': apiModule, '~/composables/useConfirm': confirmModule }, globals: {
    useApi: () => ({ $api: { get, post, patch, delete: del } }), useI18n: () => ({ t: (key: string, params?: Record<string,string>) => key === 'projects.settings.mcp.tokenMissing' ? `${key} ${params?.provider}` : key }),
    useProjectPermissions: () => ({ permissions: { value: { has: (key: string) => permissions.has(key) } } }),
    useConfirm: () => ({ confirm }),
  } })
}
const tick = async () => { await nextTick(); await Promise.resolve(); await nextTick() }
const input = async (app: ReturnType<typeof mount>, id: string, value: string) => { const n=app.one(`[data-testid="${id}"]`); (n?.props.onInput as (e: {target:{value:string}})=>void)({target:{value}}); await nextTick() }
const select = async (app: ReturnType<typeof mount>, id: string, value: string) => { const n=app.one(`[data-testid="${id}"]`); (n?.props.onChange as (e: {target:{value:string}})=>void)({target:{value}}); await nextTick() }
const toggle = async (app: ReturnType<typeof mount>, id: string, value: boolean) => { const n=app.one(`[data-testid="${id}"]`); (n?.props.onChange as (e: {target:{checked:boolean}})=>void)({target:{checked:value}}); await nextTick() }
const submit = async (app: ReturnType<typeof mount>, id: string) => { const n=app.one(`[data-testid="${id}"]`); await (n?.props.onSubmit as (e:{preventDefault:()=>void})=>Promise<void>)({preventDefault:jest.fn()}); await tick() }
afterEach(() => { get.mockReset().mockImplementation(async () => []); post.mockReset().mockImplementation(async () => ({})); patch.mockReset().mockImplementation(async () => ({})); del.mockReset().mockImplementation(async () => ({})); permissions = new Set(['project.update','project.credential.read']); confirm = jest.fn(async () => true) })

describe('SettingsMcpCard acceptance', () => {
 test('AC-1: settings page renders MCP card after web card', async () => { const { readFileSync } = await import('node:fs'); const source=readFileSync(webFile('pages','[project]','settings.vue'),'utf8'); expect(source.indexOf('<SettingsMcpCard')).toBeGreaterThan(source.indexOf('<SettingsWebCard')) })
 test('AC-2: lists server ids and URLs from GET', async () => { get.mockResolvedValueOnce([server]); const a=mount(); await tick(); expect(get).toHaveBeenCalledWith('/projects/web/mcp-servers'); expect(a.text()).toContain('docs'); expect(a.text()).toContain(server.url); a.unmount() })
 test('server list failure shows the API error rather than empty state and can retry', async () => { get.mockRejectedValueOnce({data:{message:'Server list unavailable'}}).mockResolvedValueOnce([server]); const a=mount(); await tick(); expect(a.text()).toContain('Server list unavailable'); expect(a.text()).not.toContain('projects.settings.mcp.empty'); a.one('[data-testid="mcp-list-retry"]')?.props.onClick?.(); await tick(); expect(a.text()).toContain('docs'); expect(get.mock.calls.filter(([path]) => path === '/projects/web/mcp-servers')).toHaveLength(2); a.unmount() })
 test('AC-3: add sends id url and token metadata', async () => { const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await input(a,'mcp-token-header','Authorization'); await select(a,'mcp-token-scheme','raw'); await submit(a,'mcp-add-form'); expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers',{serverId:'docs',url:server.url,headers:{},tokenHeader:'Authorization',tokenScheme:'raw',allowedTools:null,timeoutMs:30000,enabled:true,instructions:null}); a.unmount() })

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
   await input(a,'mcp-allowed-tools',' search , fetch ')
   await submit(a,'mcp-add-form')
   expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers', expect.objectContaining({ allowedTools:['search','fetch'] }))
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
   expect(a.one('[data-testid="mcp-allowed-tools"]')?.props.value).toBe('')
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
 test('AC-9: 202 add result displays the pending approval notice', async () => { post.mockResolvedValue({id:'approval-1',permissionKey:'project.update',status:'pending'}); const a=mount(); await submit(a,'mcp-add-form'); expect(a.text()).toContain('projects.settings.mcp.pendingApproval'); a.unmount() })
 test('AC-9: 202 edit result displays the pending approval notice', async () => { get.mockResolvedValue([server]); patch.mockResolvedValue({id:'approval-1',permissionKey:'project.update',status:'pending'}); const a=mount(); await tick(); a.one('[data-testid="mcp-edit"]')?.props.onClick?.(); await nextTick(); await submit(a,'mcp-add-form'); expect(a.text()).toContain('projects.settings.mcp.pendingApproval'); a.unmount() })
 test('AC-9: 202 remove result displays the pending approval notice', async () => { get.mockResolvedValue([server]); del.mockResolvedValue({id:'approval-1',permissionKey:'project.update',status:'pending'}); const a=mount(); await tick(); a.one('[data-testid="mcp-remove"]')?.props.onClick?.(); await tick(); expect(a.text()).toContain('projects.settings.mcp.pendingApproval'); a.unmount() })
 test('AC-10: 400 error appears beside form and retains values', async () => { post.mockRejectedValue({data:{message:'Bad MCP URL'}}); const a=mount(); await input(a,'mcp-server-id','docs'); await input(a,'mcp-server-url',server.url); await submit(a,'mcp-add-form'); expect(a.text()).toContain('Bad MCP URL'); expect(a.one('[data-testid="mcp-server-url"]')?.props.value).toBe(server.url); a.unmount() })
})
