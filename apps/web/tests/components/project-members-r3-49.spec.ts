import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub, projectPermissionsStub } from '../helpers/permission-nav'

// R3-49: no add-agent row once every agent is a member, and a role chip's X confirms before it removes.
const member = { principalType: 'USER', principalId: 'u1', userId: 'u1', email: 'member@example.test', agentSlug: null, name: 'Avery Member', disabled: false, joinedAt: '2026-01-01T00:00:00Z', bindings: [{ id: 'b1', roleKey: 'developer', roleName: 'Developer' }] }
const botRow = { principalType: 'AGENT', principalId: 'a1', userId: null, email: null, agentSlug: 'bot', name: 'Bot', disabled: false, joinedAt: '2026-01-01T00:00:00Z', bindings: [{ id: 'b2', roleKey: 'developer', roleName: 'Developer' }] }

const confirm = jest.fn(async () => false)
const remove = jest.fn(async () => undefined)
const reload = jest.fn(async () => undefined)

async function mount(rows: unknown[], agents: Array<{ id: string; slug: string; name: string }>) {
  const app = mountSfc(webFile('components', 'ProjectMembersPanel.vue'), {
    props: { slug: 'web', projectId: 'p1' },
    components: uiStubs,
    globals: {
      useProjectMembers: () => ({ members: ref(rows), total: ref(rows.length), hasNext: ref(false), load: jest.fn(async () => undefined), reload, loadMore: jest.fn(async () => undefined), add: jest.fn(async () => undefined) }),
      useProjectRoles: () => ({ roles: ref([{ id: 'r1', key: 'developer', name: 'Developer', description: '', system: true }]), load: jest.fn(async () => []) }),
      useRoleBindings: () => ({ create: jest.fn(async () => undefined), remove }),
      useProjectPermissions: () => projectPermissionsStub(['role.binding.manage']),
      useGlobalPermissions: () => globalPermissionsStub(['user.read']),
      useAuth: () => ({ user: ref({ id: 'admin' }) }),
      useApi: () => ({ $api: { get: jest.fn(async () => agents) } }),
      useI18n: () => enI18n(),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useConfirm: () => ({ confirm }),
    },
  })
  for (let i = 0; i < 6; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
    await nextTick()
  }
  return app
}

afterEach(() => { confirm.mockReset().mockResolvedValue(false); remove.mockClear(); reload.mockClear() })

describe('ProjectMembersPanel add-agent row (R3-49)', () => {
  test('the add-agent row is hidden when every agent is already a member', async () => {
    const app = await mount([member, botRow], [{ id: 'a1', slug: 'bot', name: 'Bot' }])
    expect(app.find('[data-testid="agent-add-form"]')).toHaveLength(0)
    expect(app.text()).toContain('Every agent is already a member of this project.')
    app.unmount()
  })

  test('the add-agent row shows while an agent is still not a member', async () => {
    const app = await mount([member], [{ id: 'a1', slug: 'bot', name: 'Bot' }, { id: 'a2', slug: 'helper', name: 'Helper' }])
    expect(app.find('[data-testid="agent-add-form"]')).toHaveLength(1)
    app.unmount()
  })
})

describe('ProjectMembersPanel role chip removal (R3-49)', () => {
  test('the chip X asks first, naming the role and the person, and removes nothing when declined', async () => {
    const app = await mount([member], [])
    const chipRemove = app.one('[data-testid="member-chip-remove"]')
    await (chipRemove?.props.onClick as () => Promise<void>)()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith({
      title: 'Remove the Developer role from Avery Member?',
      body: 'This role no longer applies to them in this project.',
      confirmLabel: 'Remove',
      destructive: true,
    })
    expect(remove).not.toHaveBeenCalled()
    app.unmount()
  })

  test('the chip X removes the role once confirmed', async () => {
    confirm.mockResolvedValue(true)
    const app = await mount([member], [])
    await (app.one('[data-testid="member-chip-remove"]')?.props.onClick as () => Promise<void>)()
    await new Promise(resolve => setImmediate(resolve))
    expect(remove).toHaveBeenCalledWith('b1')
    app.unmount()
  })
})
