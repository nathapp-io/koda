import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { computed } from 'vue'
import { loadSfc, mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import { allById, byId, call, typeInto } from '../helpers/roles-dom'
import * as apiModule from '../../composables/useApi'
import { permissionSet } from '../../lib/permissions'

const resetPath = webFile('pages', 'reset-password', '[token].vue')
const rolePath = webFile('components', 'RoleEditorDialog.vue')
const policyPath = webFile('components', 'approvals', 'ApprovalPolicyDialog.vue')
const agentPath = webFile('components', 'CreateAgentDialog.vue')
const settle = async () => { for (let i = 0; i < 10; i++) { await new Promise<void>(resolve => setTimeout(resolve, 0)) } }
const focusById = jest.fn((_id: string) => true)
const focusFirstInvalid = jest.fn((_root: unknown) => true)
const resetConfirm = jest.fn(async () => undefined)
const resetToast = { error: jest.fn() }

function resetPage(): Mounted {
  return mountSfc(resetPath, {
    globals: { useI18n: () => enI18n(), useHead: () => undefined, useRoute: () => ({ params: { token: 'tok' } }), useAppToast: () => resetToast },
    alias: { '~/composables/usePasswordActions': { usePasswordActions: () => ({ confirmReset: resetConfirm }) }, '~/lib/focus-target': { focusById } },
    components: { Button: uiStubs.Button },
  })
}
async function submitReset(m: Mounted, values: Record<string, string>): Promise<void> {
  for (const [id, value] of Object.entries(values)) {
    const n = m.one(`[id="${id}"]`)
    if (!n) throw new Error(`Missing input ${id}`)
    call(n, 'onInput', { target: { value } })
  }
  await settle()
  call(m.one('form'), 'onSubmit', { preventDefault() {}, stopPropagation() {} })
  await settle()
}

const catalog = [{ key: 'ticket.create', scope: 'project', risk: 'low', floor: 'none', default: 'none' }]
const api = { get: jest.fn(async () => catalog), post: jest.fn(async () => ({})), patch: jest.fn(async () => ({})), delete: jest.fn(async () => undefined) }
const roleToast = { error: jest.fn(), success: jest.fn() }
function roleDialog(over: { create?: jest.Mock; loadCatalog?: jest.Mock } = {}): Mounted {
  api.post.mockReset().mockImplementation(async () => ({}))
  const roles = { loadCatalog: over.loadCatalog ?? jest.fn(async () => catalog), create: over.create ?? (async () => ({})), update: jest.fn(async () => ({})) }
  return mountSfc(rolePath, {
    props: { open: true, role: null }, components: uiStubs,
    globals: { useI18n: () => enI18n(), useAppToast: () => roleToast, useRoles: () => roles },
    alias: { '~/composables/useApi': apiModule, '~/composables/useRoles': { useRoles: () => roles }, '~/lib/focus-target': { focusById } },
  })
}

const createPolicy = jest.fn(async () => ({}))
const policyToast = { error: jest.fn(), success: jest.fn() }
function policyDialog(keys: typeof catalog = catalog): Mounted {
  createPolicy.mockReset().mockResolvedValue({})
  return mountSfc(policyPath, {
    props: { open: true, base: { kind: 'global' }, policy: null, keys }, components: uiStubs,
    globals: { useI18n: () => enI18n(), useAppToast: () => policyToast, useGlobalPermissions: () => ({ permissions: computed(() => permissionSet(['role.read'])) }), useProjectPermissions: () => ({ permissions: computed(() => permissionSet(['member.read'])) }), useRoles: () => ({ load: async () => [{ id: 'r1', name: 'Ops' }] }), useProjectRoles: () => ({ load: async () => [{ id: 'r1', name: 'Ops' }] }) },
    alias: { '~/composables/useApprovalPolicies': { useApprovalPolicies: () => ({ create: createPolicy, update: jest.fn(async () => ({})) }) }, '~/composables/useApi': apiModule, '~/lib/focus-target': { focusById } },
  })
}
async function submit(m: Mounted, formId: string): Promise<void> { call(byId(m, formId), 'onSubmit', { preventDefault() {} }); await settle() }

beforeEach(() => {
  focusById.mockClear(); focusFirstInvalid.mockClear(); resetConfirm.mockClear(); resetToast.error.mockClear()
  roleToast.error.mockClear(); roleToast.success.mockClear(); policyToast.error.mockClear(); policyToast.success.mockClear()
})

describe('US-002 account/admin form error acceptance', () => {
  test('AC-1 empty reset-password blocks request and links the invalid new password to an alert', async () => {
    const m = resetPage(); await submitReset(m, { newPassword: '', confirmNewPassword: '' })
    expect(resetConfirm).not.toHaveBeenCalled()
    const field = m.one('[id="newPassword"]')
    if (!field) throw new Error('Missing newPassword')
    expect(field.props['aria-invalid']).toBe('true')
    expect(m.one(`[id="${String(field.props['aria-describedby'])}"]`)?.props.role).toBe('alert')
    m.unmount()
  })
  test('AC-2 blank reset-password focuses newPassword', async () => {
    const m = resetPage(); await submitReset(m, { newPassword: '', confirmNewPassword: '' })
    expect(focusById).toHaveBeenCalledWith('newPassword'); m.unmount()
  })
  test('AC-3 mismatch marks only confirmation invalid once new password is valid', async () => {
    const m = resetPage(); await submitReset(m, { newPassword: 'NewPassword1!', confirmNewPassword: 'Different1!' })
    expect(m.one('[id="confirmNewPassword"]')?.props['aria-invalid']).toBe('true')
    expect(m.one('[id="newPassword"]')?.props['aria-invalid']).toBeUndefined(); m.unmount()
  })
  test('AC-4 blank role key/name are invalid and key receives focus without a request', async () => {
    const m = roleDialog(); await settle(); await submit(m, 'role-form')
    expect(byId(m, 'role-key').props['aria-invalid']).toBe('true')
    expect(byId(m, 'role-name').props['aria-invalid']).toBe('true')
    expect(focusById).toHaveBeenCalledWith('role-key'); expect(api.post).not.toHaveBeenCalled(); m.unmount()
  })
  test('AC-5 role wildcard entry input has the localized accessible label', async () => {
    const m = roleDialog(); await settle()
    expect(byId(m, 'entry-input').props['aria-label']).toBe('Permission pattern'); m.unmount()
  })
  test('AC-6 API refusal keeps selected role permissions', async () => {
    const m = roleDialog({ create: jest.fn(async () => { throw new Error('refused') }) }); await settle()
    typeInto(byId(m, 'role-key'), 'ops'); typeInto(byId(m, 'role-name'), 'Ops')
    call(byId(m, 'perm-ticket.create'), 'onChange', { target: { checked: true } }); await settle(); await submit(m, 'role-form')
    expect(byId(m, 'perm-ticket.create').props.checked).toBe(true)
    expect(byId(m, 'role-key').props.modelValue).toBe('ops'); expect(m.emitted('update:open')).toHaveLength(0); m.unmount()
  })
  test('AC-7 empty policy pattern with no loaded keys refuses and links required message', async () => {
    const m = policyDialog([]); await settle(); await submit(m, 'policy-form')
    expect(createPolicy).not.toHaveBeenCalled()
    expect(m.text()).toContain('Enter a permission pattern')
    expect(byId(m, 'policy-pattern').props['aria-describedby']).toBe('policy-pattern-error'); m.unmount()
  })
  test('AC-8 empty loaded-key policy pattern focuses it and retains selector and mode', async () => {
    const m = policyDialog(); await settle()
    typeInto(byId(m, 'policy-pattern'), '')
    call(byId(m, 'policy-subject-kind'), 'onChange', { target: { value: 'role' } }); await settle()
    call(byId(m, 'policy-role'), 'onChange', { target: { value: 'r1' } })
    call(byId(m, 'policy-mode'), 'onChange', { target: { value: 'human' } }); await settle()
    await submit(m, 'policy-form')
    expect(createPolicy).not.toHaveBeenCalled(); expect(focusById).toHaveBeenCalledWith('policy-pattern')
    expect(byId(m, 'policy-role').props.value).toBe('r1'); expect(byId(m, 'policy-mode').props.value).toBe('human'); m.unmount()
  })
  test('AC-9 pristine empty policy pattern stays silent and Save enabled', async () => {
    const m = policyDialog(); await settle()
    expect(m.text()).not.toContain('Enter a permission pattern'); expect(m.text()).not.toContain('This pattern covers no approvable permission key.')
    expect(byId(m, 'policy-save').props.disabled).toBeFalsy(); m.unmount()
  })
  test('AC-9 a refused empty-pattern submit is forgotten when the dialog closes and reopens', async () => {
    const m = policyDialog([]); await settle()
    await submit(m, 'policy-form')
    expect(m.text()).toContain('Enter a permission pattern')
    expect(allById(m, 'policy-pattern-error')).toHaveLength(1)

    // Close, then open a new policy: the reopened form is pristine again, with no error and Save enabled.
    m.setProps({ open: false }); await settle()
    m.setProps({ open: true }); await settle()

    expect(m.text()).not.toContain('Enter a permission pattern')
    expect(allById(m, 'policy-pattern-error')).toHaveLength(0)
    expect(byId(m, 'policy-pattern').props['aria-describedby']).toBeUndefined()
    expect(byId(m, 'policy-pattern').props['aria-invalid']).toBeUndefined()
    expect(byId(m, 'policy-save').props.disabled).toBeFalsy()
    m.unmount()
  })
  test('AC-10 non-empty policy pattern with unloaded keys is submitted', async () => {
    const m = policyDialog([]); await settle(); typeInto(byId(m, 'policy-pattern'), 'ticket.*'); await settle(); await submit(m, 'policy-form')
    expect(createPolicy).toHaveBeenCalledTimes(1); m.unmount()
  })
  test('AC-11 agent Next marks Name and Slug invalid and focuses explicit Name field ID', async () => {
    const create = jest.fn(async () => ({}))
    const agentFocus = jest.fn((_id: string) => true)
    const m = mountSfc(agentPath, {
      props: { open: true }, components: { ...uiStubs, FormField: loadSfc(webFile('components', 'ui', 'form', 'FormField.vue')), FormControl: loadSfc(webFile('components', 'ui', 'form', 'FormControl.vue')), FormLabel: loadSfc(webFile('components', 'ui', 'form', 'FormLabel.vue')), FormMessage: loadSfc(webFile('components', 'ui', 'form', 'FormMessage.vue')), FormItem: { template: '<div><slot /></div>' } },
      globals: { useI18n: () => enI18n(), useAppToast: () => ({ error: jest.fn(), success: jest.fn() }), useApi: () => ({ $api: { get: async () => [], post: async () => ({}) } }), useGlobalPermissions: () => ({ permissions: computed(() => permissionSet([])) }), useCreateAgent: () => ({ create }), useRoles: () => ({ roles: computed(() => []), load: async () => [] }) },
      alias: { '~/composables/useCreateAgent': { DEFAULT_AGENT_PROJECT_ROLE: 'agent', useCreateAgent: () => ({ create }) }, '~/composables/useFirstSignIn': { useFirstSignIn: () => ({ state: computed(() => 'stopped'), restart: jest.fn(), stop: jest.fn() }) }, '~/lib/focus-target': { focusById: agentFocus } },
    })
    await submit(m, 'create-agent-form')
    expect(m.one('[id="create-agent-name"]')?.props['aria-invalid']).toBe('true')
    expect(m.one('[id="create-agent-slug"]')?.props['aria-invalid']).toBe('true')
    expect(agentFocus).toHaveBeenCalledWith('create-agent-name'); m.unmount()
  })
})
