import { describe, test, expect } from '@jest/globals'
import { computed, ref, nextTick, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'

const file = webFile('components', 'ProjectSetupChecklist.vue')
const rows = [
  { key: 'repos', done: false }, { key: 'agents', done: false },
  { key: 'runner', done: true }, { key: 'knowledge', done: false },
]
const statusModule = (items = ref(rows), load = jest.fn(async () => undefined)) => ({ useProjectSetupStatus: () => ({ items, pending: ref(false), load }) })
function mount(items = ref(rows), options: { storage?: Storage; permissions?: ReturnType<typeof ref>; pending?: ReturnType<typeof ref>; load?: jest.Mock } = {}) {
  const storage = options.storage ?? { getItem: () => null, setItem: jest.fn() } as unknown as Storage
  const permissions = options.permissions ?? ref({ has: () => true })
  const permissionPending = options.pending ?? ref(false)
  const load = options.load ?? jest.fn(async () => undefined)
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  return { app: mountSfc(file, {
    props: { slug: 'pulse' }, globals: { useI18n: () => enI18n(), watch, computed,
      useProjectPermissionsFor: () => ({ permissions, pending: permissionPending }) },
    alias: { '~/composables/usePermissions': { useProjectPermissionsFor: () => ({ permissions, pending: permissionPending }) },
      '~/composables/useProjectSetupStatus': statusModule(items, load) },
  }), storage, load }
}

describe('ProjectSetupChecklist', () => {
  test('AC-1: renders one row per setup item', () => {
    const { app } = mount(); expect(app.one('[data-testid="project-setup-checklist"]')).toBeDefined()
    expect(app.find('[data-testid="project-setup-item-repos"]')).toHaveLength(1)
    expect(app.find('[data-testid="project-setup-item-agents"]')).toHaveLength(1)
    expect(app.find('[data-testid="project-setup-item-runner"]')).toHaveLength(1)
    expect(app.find('[data-testid="project-setup-item-knowledge"]')).toHaveLength(1); app.unmount()
  })
  test.each([['repos','/pulse/repos'],['agents','/pulse/settings?tab=members'],['knowledge','/pulse/settings?tab=knowledge']])('AC link: %s links to %s', (key, href) => {
    const { app } = mount(); expect(app.find('a').some(a => a.props.href === href)).toBe(true); app.unmount()
  })
  test('AC-5: unfinished runner shows hint without a link', () => {
    const { app } = mount(ref([{ key: 'runner', done: false }])); expect(app.text()).toContain('An enabled runner is needed to run work.'); expect(app.find('a')).toHaveLength(1); app.unmount()
  })
  test('AC-6: done row shows done copy when another row remains', () => { const { app } = mount(ref([{ key: 'runner', done: true }, { key: 'repos', done: false }])); expect(app.text()).toContain('Done'); app.unmount() })
  test('AC-7: continue setup link has wizard route', () => { const { app } = mount(); expect(app.find('a').some(a => a.props.href === '/projects/new?project=pulse&step=repos')).toBe(true); app.unmount() })
  test('AC-8: hides when all items done', () => { const { app } = mount(ref(rows.map(item => ({ ...item, done: true })))); expect(app.one('[data-testid="project-setup-checklist"]')).toBeUndefined(); app.unmount() })
  test('AC-9: hides with no items', () => { const { app } = mount(ref([])); expect(app.one('[data-testid="project-setup-checklist"]')).toBeUndefined(); app.unmount() })
  test('AC-10: honors stored dismissal', () => { const { app } = mount(ref(rows), { storage: { getItem: key => key === 'koda.projectSetup.dismissed.pulse' ? '1' : null, setItem: jest.fn() } as unknown as Storage }); expect(app.one('[data-testid="project-setup-checklist"]')).toBeUndefined(); app.unmount() })
  test('AC-11: dismiss stores the scoped key', () => { const storage = { getItem: () => null, setItem: jest.fn() } as unknown as Storage; const { app } = mount(ref(rows), { storage }); app.find('button').find(b => app.textOf(b) === 'projects.setup.dismiss')?.props.onClick?.(); expect(storage.setItem).toHaveBeenCalledWith('koda.projectSetup.dismissed.pulse', '1'); app.unmount() })
  test('AC-12: hides if storage write throws', () => { const { app } = mount(ref(rows), { storage: { getItem: () => null, setItem: () => { throw Error('blocked') } } as unknown as Storage }); app.find('button').find(b => app.textOf(b) === 'projects.setup.dismiss')?.props.onClick?.(); expect(app.one('[data-testid="project-setup-checklist"]')).toBeUndefined(); app.unmount() })
  test('AC-13: storage read failure treats checklist as not dismissed', () => { const { app } = mount(ref(rows), { storage: { getItem: () => { throw Error('blocked') }, setItem: jest.fn() } as unknown as Storage }); expect(app.one('[data-testid="project-setup-checklist"]')).toBeDefined(); app.unmount() })
  test('AC-14: waits for permissions before loading', async () => { const permissions = ref({ has: () => true }); const pending = ref(true); const { app, load } = mount(ref(rows), { permissions, pending }); expect(load).not.toHaveBeenCalled(); pending.value = false; await nextTick(); expect(load).toHaveBeenCalledTimes(1); app.unmount() })
})
