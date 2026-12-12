import { describe, test, expect, jest, afterEach } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { uiStubs, i18nStub } from '../helpers/fleet-harness'
import { veeFormStubs } from '../helpers/vee-form-harness'
import * as apiModule from '../../composables/useApi'
import { projectPermissionsStub } from '../helpers/permission-nav'

const cardFile = webFile('components', 'SettingsProviderKeysCard.vue')
const row = (overrides: Record<string, unknown> = {}) => ({ id: 't1', scope: 'PROJECT', projectId: 'p1', repoId: null, providerId: 'mcp-github', name: 'GitHub', last4: '1234', fingerprint: 'abcdef012345', disabled: false, createdBy: 'u1', updatedAt: '', ...overrides })
interface Options { rows?: unknown[]; servers?: unknown[]; mcpFailure?: boolean; keys?: readonly string[] }
function setup(options: Options = {}) {
  const get = jest.fn(async (path: string): Promise<unknown> => {
    if (path.endsWith('/fleet/model-providers')) return { providers: [], vaultRunners: 1, modelAvailable: true }
    if (path.endsWith('/mcp-servers')) { if (options.mcpFailure) throw new Error('offline'); return options.servers ?? [] }
    if (path.endsWith('/fleet/repos')) return { records: [{ id: 'r1', owner: 'acme', name: 'app' }] }
    if (path.endsWith('/provider-credentials')) return { records: options.rows ?? [] }
    throw new Error(`unexpected GET ${path}`)
  })
  const post = jest.fn(async () => ({}))
  const patch = jest.fn(async () => ({}))
  const app = mountSfc(cardFile, { props: { slug: 'acme' }, components: { ...uiStubs, ...veeFormStubs() }, alias: { '~/composables/useApi': apiModule }, globals: { useApi: () => ({ $api: { get, post, patch, delete: jest.fn() } }), useI18n: () => ({ ...i18nStub(), t: (key: string) => key === 'fleet.providerKeys.toolTokens.title' ? 'Tool tokens' : key }), useAppToast: () => ({ error: jest.fn() }), useProjectPermissions: () => projectPermissionsStub(options.keys ?? ['project.credential.read', 'project.credential.create', 'project.credential.update']), useConfirm: () => ({ confirm: jest.fn(async () => false) }) } })
  return { app, get, post, patch }
}
const node = (app: Mounted, id: string): FakeNode | undefined => app.find(`[data-testid="${id}"]`)[0]
async function flush() { for (let i = 0; i < 5; i++) await nextTick(); await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
function set(app: Mounted, id: string, value: string) { const n = node(app, id); if (!n) throw new Error(`missing ${id}`); (n.props['onUpdate:modelValue'] as (value: string) => void)(value) }

afterEach(() => jest.clearAllMocks())

describe('US-009 Tool tokens section', () => {
  test('AC-1: tool rows render inside tool-tokens-section', async () => {
    const { app } = setup({ rows: [row(), row({ id: 't2', providerId: 'tavily', name: 'Search' })] }); await flush()
    const section = node(app, 'tool-tokens-section'); expect(section).toBeDefined(); expect(app.textOf(section as FakeNode)).toContain('mcp-github · GitHub'); expect(app.textOf(section as FakeNode)).toContain('tavily · Search'); app.unmount()
  })
  test('AC-2: tool section renders its heading', async () => { const { app } = setup(); await flush(); expect(app.textOf(node(app, 'tool-tokens-section') as FakeNode)).toContain('Tool tokens'); app.unmount() })
  test('AC-3: provider choices are MCP servers with token headers then search providers', async () => {
    const { app } = setup({ servers: [{ serverId: 'github', tokenHeader: 'Authorization' }, { serverId: 'docs' }] }); await flush()
    const select = node(app, 'tool-token-provider'); expect(select).toBeDefined(); expect(app.find('SelectItem', select as FakeNode).map(item => item.props.value)).toEqual(['mcp-github', 'tavily', 'brave', 'exa']); app.unmount()
  })
  test('AC-4: rejected MCP read retains search-provider choices', async () => {
    const { app } = setup({ mcpFailure: true }); await flush()
    const select = node(app, 'tool-token-provider'); expect(select).toBeDefined(); expect(app.find('SelectItem', select as FakeNode).map(item => item.props.value)).toEqual(['tavily', 'brave', 'exa']); app.unmount()
  })
  test('AC-5: repository tool token sends the exact scoped payload', async () => {
    const { app, post } = setup({ servers: [{ serverId: 'github', tokenHeader: 'Authorization' }] }); await flush()
    ;(node(app, 'tool-token-scope-repo')?.props.onClick as () => void)(); await flush()
    set(app, 'tool-token-repo', 'r1'); set(app, 'tool-token-provider', 'mcp-github'); set(app, 'tool-token-name', 'GitHub token'); set(app, 'tool-token-secret', 'sk-live-0123456789abcdef'); await flush(); const form = node(app, 'tool-token-add-form'); await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined }); await flush()
    expect(post).toHaveBeenCalledWith('/projects/acme/provider-credentials', { providerId: 'mcp-github', name: 'GitHub token', key: 'sk-live-0123456789abcdef', repoId: 'r1' }); app.unmount()
  })
  test('AC-5b: switching Repository back to Project still submits the tool token', async () => {
    const { app, post } = setup({ servers: [{ serverId: 'docs', tokenHeader: 'Authorization' }] }); await flush()
    // The repository field unmounts on the way back to the project scope; its dropped value must not block the submit.
    ;(node(app, 'tool-token-scope-repo')?.props.onClick as () => void)(); await flush()
    set(app, 'tool-token-repo', 'r1'); await flush()
    ;(node(app, 'tool-token-scope-project')?.props.onClick as () => void)(); await flush()
    expect(node(app, 'tool-token-repo')).toBeUndefined()
    set(app, 'tool-token-provider', 'mcp-docs'); set(app, 'tool-token-name', 'Docs token'); set(app, 'tool-token-secret', 'sk-live-0123456789abcdef'); await flush()
    const form = node(app, 'tool-token-add-form'); await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined }); await flush()
    expect(post).toHaveBeenCalledWith('/projects/acme/provider-credentials', { providerId: 'mcp-docs', name: 'Docs token', key: 'sk-live-0123456789abcdef' }); app.unmount()
  })
  test('AC-6: create permission gates the tool add form', async () => {
    const denied = setup({ keys: ['project.credential.read'] }); await flush(); expect(node(denied.app, 'tool-token-add-form')).toBeUndefined(); denied.app.unmount()
    const allowed = setup(); await flush(); expect(node(allowed.app, 'tool-token-add-form')).toBeDefined(); allowed.app.unmount()
  })
  test('AC-7: rotating a tool token patches key only', async () => {
    const { app, patch } = setup({ rows: [row()] }); await flush()
    const input = node(app, 'provider-key-rotate-input-t1'); (input?.props.onInput as (event: unknown) => void)({ target: { value: 'sk-live-0123456789abcdef' } }); await flush()
    await (node(app, 'provider-key-rotate-t1')?.props.onClick as () => Promise<void>)(); await flush()
    expect(patch).toHaveBeenCalledWith('/projects/acme/provider-credentials/t1', { key: 'sk-live-0123456789abcdef' }); app.unmount()
  })
})
