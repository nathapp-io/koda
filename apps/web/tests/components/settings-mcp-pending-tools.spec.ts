import { describe, test, expect, jest, afterEach } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import * as apiModule from '../../composables/useApi'

const file = webFile('components', 'SettingsMcpPendingTools.vue')
const post = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
let permissions = new Set(['project.update'])
const server = {
  serverId: 'docs',
  approvedTools: { lookup: 'a'.repeat(64) },
  readOnlyTools: [],
  pendingTools: [
    { name: 'search', reason: 'schema-changed', description: 'Find documentation', schemaHash: 'b'.repeat(64), at: '' },
    { name: 'fetch', reason: 'absent-from-lock', description: 'Fetch a page', schemaHash: 'c'.repeat(64), at: '' },
  ],
}
function mount(over: { server?: typeof server } = {}) {
  return mountSfc(file, { props: { slug: 'web', server: over.server ?? server }, alias: { '~/composables/useApi': apiModule }, globals: {
    useApi: () => ({ $api: { post } }), useI18n: () => ({ t: (key: string) => key }),
    useProjectPermissions: () => ({ permissions: { value: { has: (key: string) => permissions.has(key) } } }),
  } })
}
const tick = async () => { await nextTick(); await Promise.resolve(); await nextTick() }
const change = async (app: ReturnType<typeof mount>, selector: string, checked: boolean) => {
  const node = app.one(selector)
  ;(node?.props.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked } })
  await nextTick()
}
const save = async (app: ReturnType<typeof mount>) => {
  const form = app.one('[data-testid="mcp-tools-form"]')
  await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
  await tick()
}
afterEach(() => { post.mockReset().mockImplementation(async () => ({})); permissions = new Set(['project.update']) })

describe('SettingsMcpPendingTools acceptance', () => {
  test('AC-1: pending tool row shows name, reason and description', () => {
    const app = mount()
    expect(app.text()).toContain('search')
    expect(app.text()).toContain('schema-changed')
    expect(app.text()).toContain('Find documentation')
    expect(app.text()).toContain('fetch')
    expect(app.text()).toContain('absent-from-lock')
    expect(app.text()).toContain('Fetch a page')
    app.unmount()
  })
  test('AC-2: approving a pending tool posts the retained approved set and its schema hash', async () => {
    const app = mount()
    await change(app, '[data-testid="mcp-pending-search"]', true)
    await save(app)
    expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/approve', {
      tools: [{ name: 'lookup', schemaHash: 'a'.repeat(64) }, { name: 'search', schemaHash: 'b'.repeat(64) }], readOnly: [],
    })
    app.unmount()
  })
  test('unselected schema-changed pending tool retains its previously approved hash', async () => {
    const changed = { ...server, approvedTools: { search: 'd'.repeat(64) } }
    const app = mount({ server: changed })
    await save(app)
    expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/approve', {
      tools: [{ name: 'search', schemaHash: 'd'.repeat(64) }], readOnly: [],
    })
    app.unmount()
  })
  test('tool names that collide with object properties are saved and not implicitly read-only', async () => {
    const unusualNames = { ...server, approvedTools: {}, readOnlyTools: [], pendingTools: [
      { name: '__proto__', reason: 'absent-from-lock', description: 'Prototype-named tool', schemaHash: 'e'.repeat(64), at: '' },
      { name: 'constructor', reason: 'absent-from-lock', description: 'Constructor-named tool', schemaHash: 'f'.repeat(64), at: '' },
    ] }
    const app = mount({ server: unusualNames })
    await change(app, '[data-testid="mcp-pending-__proto__"]', true)
    await change(app, '[data-testid="mcp-pending-constructor"]', true)
    await save(app)
    expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/approve', {
      tools: [
        { name: '__proto__', schemaHash: 'e'.repeat(64) },
        { name: 'constructor', schemaHash: 'f'.repeat(64) },
      ], readOnly: [],
    })
    app.unmount()
  })
  test('AC-3: setting an approved tool read-only saves it in readOnly', async () => {
    const app = mount()
    await change(app, '[data-testid="mcp-readonly-lookup"]', true)
    await save(app)
    expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/approve', expect.objectContaining({ readOnly: ['lookup'] }))
    app.unmount()
  })
  test('AC-4: unchecking an approved tool omits it from the full approved set', async () => {
    const app = mount()
    await change(app, '[data-testid="mcp-approved-lookup"]', false)
    await save(app)
    expect(post).toHaveBeenCalledWith('/projects/web/mcp-servers/docs/approve', { tools: [], readOnly: [] })
    app.unmount()
  })
  test('AC-5: users without project.update see pending descriptions but no controls', () => {
    permissions = new Set()
    const app = mount()
    expect(app.text()).toContain('Find documentation')
    expect(app.one('[data-testid="mcp-pending-search"]')).toBeUndefined()
    expect(app.one('[data-testid="mcp-readonly-lookup"]')).toBeUndefined()
    expect(app.one('[data-testid="mcp-tools-save"]')).toBeUndefined()
    app.unmount()
  })
  test('AC-6: a pending approval response shows the approval notice', async () => {
    post.mockResolvedValue({ id: 'approval-1', permissionKey: 'project.update', status: 'pending' })
    const app = mount()
    await change(app, '[data-testid="mcp-pending-search"]', true)
    await save(app)
    expect(app.text()).toContain('projects.settings.mcp.pendingApproval')
    expect(app.one('[data-testid="mcp-pending-search"]')?.props.checked).toBe(true)
    app.unmount()
  })
  test('AC-7: empty pending and approved sets show the localized empty state', () => {
    const app = mount({ server: { ...server, approvedTools: {}, readOnlyTools: [], pendingTools: [] } })
    expect(app.text()).toContain('projects.settings.mcp.pending.none')
    app.unmount()
  })
})
