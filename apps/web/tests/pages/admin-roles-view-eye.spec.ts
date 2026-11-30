import { describe, expect, test, jest, beforeEach } from '@jest/globals'
import { computed, h } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import { fakeApi, role, settle } from '../helpers/roles-fixtures'
import { allById, byId } from '../helpers/roles-dom'
import { permissionSet } from '../../lib/permissions'
import * as apiModule from '../../composables/useApi'
import { useRoles } from '../../composables/useRoles'

// R3-54: a locked role's "View" action uses an eye icon, and each row shows the role's description.
const pagePath = webFile('pages', 'admin', 'roles.vue')
const LOCKED = role({ id: 'l1', key: 'owner', name: 'Owner', description: 'Full access to the project', scope: 'PROJECT', system: true, locked: true, permissions: ['*'] })
const CUSTOM = role({ id: 'c1', key: 'qa', name: 'QA', description: 'Runs the QA pass', scope: 'GLOBAL' })

// Each lucide icon renders as an element carrying its name, so a test can tell them apart.
const namedIcons = new Proxy({}, {
  get: (_target, name: string) => ({ name, render: () => h('x-icon', { 'data-icon': name }) }),
})

beforeEach(() => { (globalThis as Record<string, unknown>).useApi = undefined })

async function mountRoles(): Promise<Mounted> {
  const api = fakeApi([LOCKED, CUSTOM])
  ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
  const held = permissionSet(['role.read', 'role.manage'])
  const app = mountSfc(pagePath, {
    components: uiStubs,
    alias: { 'lucide-vue-next': namedIcons, '~/composables/useApi': apiModule },
    globals: {
      useI18n: () => enI18n(),
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      useRoles,
      useConfirm: () => ({ confirm: jest.fn(async () => true) }),
      useGlobalPermissions: () => ({ permissions: computed(() => held) }),
    },
  })
  await settle()
  return app
}

describe('admin roles: view action and descriptions', () => {
  test('R3-54: a locked role shows View with an eye icon; an editable role shows Edit with a pencil', async () => {
    const app = await mountRoles()
    const rows = allById(app, 'role-row')
    const lockedRow = rows.find(r => r.props['data-key'] === 'owner') as FakeNode
    const customRow = rows.find(r => r.props['data-key'] === 'qa') as FakeNode
    const lockedButton = byId(app, 'role-edit', lockedRow)
    const customButton = byId(app, 'role-edit', customRow)
    expect(app.find('[data-icon="Eye"]', lockedButton)).toHaveLength(1)
    expect(app.find('[data-icon="Pencil"]', lockedButton)).toHaveLength(0)
    expect(app.find('[data-icon="Pencil"]', customButton)).toHaveLength(1)
    expect(app.find('[data-icon="Eye"]', customButton)).toHaveLength(0)
    app.unmount()
  })

  test('R3-54: each row shows the role description under its name', async () => {
    const app = await mountRoles()
    const rows = allById(app, 'role-row')
    const lockedRow = rows.find(r => r.props['data-key'] === 'owner') as FakeNode
    const customRow = rows.find(r => r.props['data-key'] === 'qa') as FakeNode
    expect(app.textOf(allById(app, 'role-description', lockedRow)[0] as FakeNode)).toBe('Full access to the project')
    expect(app.textOf(allById(app, 'role-description', customRow)[0] as FakeNode)).toBe('Runs the QA pass')
    app.unmount()
  })
})
