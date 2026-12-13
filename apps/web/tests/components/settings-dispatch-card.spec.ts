import { describe, test, expect, jest, afterEach } from '@jest/globals'
import { defineComponent, h } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

const patch = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ slug: 'web' }))
const load = jest.fn<() => Promise<void>>(async () => undefined)
let held = true
let options: { profileOptions: { value: string[] }; profileDescriptions: { value: Record<string, string> } } = { profileOptions: { value: ['native', 'codex'] }, profileDescriptions: { value: { native: 'Native Opus' } } }
const token = defineComponent({
  props: ['modelValue', 'suggestions', 'descriptions', 'collapsible', 'disabled', 'testId'],
  emits: ['update:modelValue'],
  setup(props, { emit, attrs }) {
    return () => h('button', { ...attrs, 'data-testid': props.testId, 'data-model': JSON.stringify(props.modelValue), 'data-suggestions': JSON.stringify(props.suggestions), 'data-descriptions': JSON.stringify(props.descriptions), 'data-disabled': props.disabled, onClick: () => emit('update:modelValue', ['native', 'codex']) })
  },
})
function mountCard(recommendedProfiles: string[] = ['native']) {
  const toast = toastRecorder()
  const app = mountSfc(webFile('components', 'SettingsDispatchCard.vue'), {
    props: { project: { slug: 'web', recommendedProfiles } },
    alias: { '~/composables/useApi': apiModule, '~/components/fleet/FleetTokenListInput.vue': { __esModule: true, default: token } },
    globals: {
      useApi: () => ({ $api: { patch } }), useI18n: () => enI18n(), useAppToast: () => toast,
      useProjectPermissions: () => ({ permissions: { value: { has: () => held } } }),
      useFleetDispatchOptions: () => ({ load, profileOptions: options.profileOptions, profileDescriptions: options.profileDescriptions }),
    },
  })
  return { app, toast }
}
afterEach(() => { patch.mockReset().mockImplementation(async () => ({ slug: 'web' })); load.mockReset().mockResolvedValue(undefined); held = true; options = { profileOptions: { value: ['native', 'codex'] }, profileDescriptions: { value: { native: 'Native Opus' } } } })

describe('SettingsDispatchCard', () => {
  test('AC-1: initializes token input from project recommendations', () => { const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-model']).toBe('["native"]'); app.unmount() })
  test('AC-2: passes runner profile names as suggestions', () => { const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-suggestions']).toBe('["native","codex"]'); app.unmount() })
  test('AC-3: passes runner profile descriptions', () => { const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-descriptions']).toBe('{"native":"Native Opus"}'); app.unmount() })
  test('AC-4: patches the edited profile chain', async () => { const { app } = mountCard(); (app.one('[data-testid="settings-dispatch-profiles"]')?.props.onClick as () => void)(); await (app.one('[data-testid="settings-dispatch-save"]')?.props.onClick as () => Promise<void>)(); expect(patch).toHaveBeenCalledWith('/projects/web', { recommendedProfiles: ['native', 'codex'] }); app.unmount() })
  test('AC-5: saved project toasts updated copy', async () => { const { app, toast } = mountCard(); await (app.one('[data-testid="settings-dispatch-save"]')?.props.onClick as () => Promise<void>)(); expect(toast.successes).toContain('Project updated successfully'); app.unmount() })
  test('AC-6: saved project emits saved', async () => { const { app } = mountCard(); await (app.one('[data-testid="settings-dispatch-save"]')?.props.onClick as () => Promise<void>)(); expect(app.emitted('saved')).toHaveLength(1); app.unmount() })
  test('AC-7: approval result displays its request id', async () => { patch.mockResolvedValue({ id: 'apr-1', permissionKey: 'project.update', status: 'pending' }); const { app } = mountCard(); await (app.one('[data-testid="settings-dispatch-save"]')?.props.onClick as () => Promise<void>)(); expect(app.one('[data-testid="settings-dispatch-pending"]')).toBeDefined(); expect(app.text()).toContain('apr-1'); app.unmount() })
  test('AC-8: approval-pending result does not emit saved', async () => { patch.mockResolvedValue({ id: 'apr-1', permissionKey: 'project.update', status: 'pending' }); const { app } = mountCard(); await (app.one('[data-testid="settings-dispatch-save"]')?.props.onClick as () => Promise<void>)(); expect(app.emitted('saved')).toHaveLength(0); app.unmount() })
  test('AC-9: rejected save toasts extracted API error', async () => { patch.mockRejectedValue(new Error('forbidden')); const { app, toast } = mountCard(); await (app.one('[data-testid="settings-dispatch-save"]')?.props.onClick as () => Promise<void>)(); expect(toast.errors).toContain('forbidden'); app.unmount() })
  test('AC-10: save is disabled without project.update', () => { held = false; const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-save"]')?.props.disabled).toBe(true); app.unmount() })
  test('AC-11: token input is disabled without project.update', () => { held = false; const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-disabled']).toBe(true); app.unmount() })
  test('AC-12: failed runner load leaves suggestions empty', async () => { options = { profileOptions: { value: [] }, profileDescriptions: { value: {} } }; load.mockRejectedValue(new Error('offline')); const { app } = mountCard(); await Promise.resolve(); await Promise.resolve(); expect(load).toHaveBeenCalledTimes(1); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-suggestions']).toBe('[]'); app.unmount() })
  test('AC-13: prop changes resynchronize recommendations', async () => { const { app } = mountCard(); app.setProps({ project: { slug: 'web', recommendedProfiles: ['codex'] } }); await Promise.resolve(); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-model']).toBe('["codex"]'); app.unmount() })
})
