import { describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import { mountSfc, webFile, type FakeNode } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

const file = webFile('components', 'SettingsVcsCard.vue')
const record = { provider: 'github', repoOwner: 'acme', repoName: 'app', syncMode: 'polling', pollingIntervalMs: 600000, lastSyncedAt: '2026-01-01T00:00:00.000Z' }
function mount(connection: unknown, opts: { allowed?: boolean; confirm?: boolean; result?: unknown } = {}) {
  const remove = jest.fn(async () => opts.result ?? undefined)
  const confirm = jest.fn(async () => opts.confirm ?? true)
  const app = mountSfc(file, { props: { connection }, components: uiStubs, alias: { '~/composables/useApi': apiModule }, globals: {
    useApi: () => ({ $api: { delete: remove } }), useRoute: () => ({ params: { project: 'demo' } }), useI18n: () => i18nStub(),
    useConfirm: () => ({ confirm }), useProjectPermissions: () => ({ permissions: ref({ has: (key: string) => key === 'vcs.connection.delete' && (opts.allowed ?? true) }) }), useAppToast: () => ({ error: jest.fn() }),
  } })
  return { app, remove, confirm }
}
const button = (app: ReturnType<typeof mount>['app'], label: string) => app.find('[data-stub="button"]').find(node => app.textOf(node).includes(label))
const click = async (node: FakeNode | undefined) => { await (node?.props.onClick as (() => Promise<void>) | undefined)?.() }

describe('SettingsVcsCard legacy view', () => {
  test('AC-1: no connection links to project repositories', () => { const { app } = mount(null); expect(app.find('[data-stub="nuxt-link"]').some(link => link.props.to === '/demo/repos')).toBe(true); app.unmount() })
  test('AC-2: legacy provider and repo are shown', () => { const { app } = mount(record); expect(app.text()).toContain('acme/app'); expect(app.text()).toContain('github'); app.unmount() })
  test('AC-3: moved notice includes repositories link', () => { const { app } = mount(record); expect(app.text()).toContain('vcs.legacy.moved'); expect(app.find('[data-stub="nuxt-link"]').some(link => link.props.to === '/demo/repos')).toBe(true); app.unmount() })
  /**
   * B5 (branch fix): the sync-mode label is looked up with a complete key. Building the key at render time
   * recorded a `vcs.legacy.modes.` key in the i18n gate and would render a dotted path for any mode the
   * prefix-join missed; the mapping is fixed now and an unknown mode falls back to its raw value.
   */
  test('B5: shows the complete translation key of the stored sync mode', () => {
    const { app } = mount(record)
    // The whole key, not the prefix the old concatenation produced (which the i18n gate reported missing).
    expect(app.text()).toContain('vcs.legacy.modes.polling')
    app.unmount()
  })
  test('B5: an unknown mode renders its raw value, never a missing key', () => {
    const { app } = mount({ ...record, syncMode: 'carrier-pigeon' })
    expect(app.text()).toContain('carrier-pigeon')
    app.unmount()
  })

  test('AC-4: read-only card contains no inputs', () => { const { app } = mount(record); expect(app.find('input')).toHaveLength(0); app.unmount() })
  test('AC-5: delete permission shows Delete', () => { const { app } = mount(record); expect(button(app, 'vcs.legacy.delete')).toBeDefined(); app.unmount() })
  test('AC-6: no delete permission hides Delete', () => { const { app } = mount(record, { allowed: false }); expect(button(app, 'vcs.legacy.delete')).toBeUndefined(); app.unmount() })
  test('AC-7: confirming Delete issues legacy DELETE endpoint', async () => { const { app, remove } = mount(record); await click(button(app, 'vcs.legacy.delete')); expect(remove).toHaveBeenCalledWith('/projects/demo/vcs'); app.unmount() })
  test('AC-8: successful confirmed delete emits changed', async () => { const { app } = mount(record); await click(button(app, 'vcs.legacy.delete')); expect(app.emitted('changed')).toHaveLength(1); app.unmount() })
  test('AC-9: declined confirmation makes no delete request', async () => { const { app, remove } = mount(record, { confirm: false }); await click(button(app, 'vcs.legacy.delete')); expect(remove).not.toHaveBeenCalled(); app.unmount() })
  test('AC-10: pending delete approval does not emit changed', async () => { const { app } = mount(record, { result: { id: 'approval-1', status: 'pending', permissionKey: 'vcs.connection.delete' } }); await click(button(app, 'vcs.legacy.delete')); expect(app.emitted('changed')).toHaveLength(0); app.unmount() })
})
