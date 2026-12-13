import { describe, test, expect, jest, afterEach } from '@jest/globals'
import { nextTick } from 'vue'
import { defineComponent, h } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

const patch = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ slug: 'web' }))
const load = jest.fn<() => Promise<void>>(async () => undefined)
let held = true
let options: { profileOptions: { value: string[] }; profileDescriptions: { value: Record<string, string> } } = { profileOptions: { value: ['native', 'codex'] }, profileDescriptions: { value: { native: 'Native Opus' } } }
/** What the stub token input emits next: the person typing a chain. */
let nextChain: string[] = ['native', 'codex']
const token = defineComponent({
  props: ['modelValue', 'suggestions', 'descriptions', 'collapsible', 'disabled', 'testId'],
  emits: ['update:modelValue'],
  setup(props, { emit, attrs }) {
    return () => h('button', { ...attrs, 'data-testid': props.testId, 'data-model': JSON.stringify(props.modelValue), 'data-suggestions': JSON.stringify(props.suggestions), 'data-descriptions': JSON.stringify(props.descriptions), 'data-disabled': props.disabled, onClick: () => emit('update:modelValue', nextChain) })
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
/** Drains vee-validate's debounced (5 ms) schema validation and the render it triggers. */
async function flush(): Promise<void> {
  await nextTick()
  await new Promise(resolve => setTimeout(resolve, 20))
  for (let i = 0; i < 3; i += 1) await nextTick()
}
const modelOf = (app: Mounted) => app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-model']
const press = (app: Mounted, testId: string) => (app.one(`[data-testid="${testId}"]`)?.props.onClick as () => unknown)()
const textOfId = (app: Mounted, testId: string): string => {
  const found = app.one(`[data-testid="${testId}"]`)
  if (!found) throw new Error(`no "${testId}" in: ${app.text()}`)
  return app.textOf(found)
}
/** Types a chain into the stub token input. */
async function editChain(app: Mounted, chain: string[]): Promise<void> {
  nextChain = chain
  press(app, 'settings-dispatch-profiles')
  await flush()
}
afterEach(() => { patch.mockReset().mockImplementation(async () => ({ slug: 'web' })); load.mockReset().mockResolvedValue(undefined); held = true; nextChain = ['native', 'codex']; options = { profileOptions: { value: ['native', 'codex'] }, profileDescriptions: { value: { native: 'Native Opus' } } } })

describe('SettingsDispatchCard', () => {
  test('AC-1: initializes token input from project recommendations', () => { const { app } = mountCard(); expect(modelOf(app)).toBe('["native"]'); app.unmount() })
  test('AC-2: passes runner profile names as suggestions', () => { const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-suggestions']).toBe('["native","codex"]'); app.unmount() })
  test('AC-3: passes runner profile descriptions', () => { const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-descriptions']).toBe('{"native":"Native Opus"}'); app.unmount() })
  test('AC-4: patches the edited profile chain', async () => { const { app } = mountCard(); await editChain(app, ['native', 'codex']); await press(app, 'settings-dispatch-save'); expect(patch).toHaveBeenCalledWith('/projects/web', { recommendedProfiles: ['native', 'codex'] }); app.unmount() })
  test('AC-5: saved project toasts updated copy', async () => { const { app, toast } = mountCard(); await press(app, 'settings-dispatch-save'); expect(toast.successes).toContain('Project updated successfully'); app.unmount() })
  test('AC-6: saved project emits saved', async () => { const { app } = mountCard(); await press(app, 'settings-dispatch-save'); expect(app.emitted('saved')).toHaveLength(1); app.unmount() })
  test('AC-7: approval result displays its request id', async () => { patch.mockResolvedValue({ id: 'apr-1', permissionKey: 'project.update', status: 'pending' }); const { app } = mountCard(); await press(app, 'settings-dispatch-save'); expect(app.one('[data-testid="settings-dispatch-pending"]')).toBeDefined(); expect(app.text()).toContain('apr-1'); app.unmount() })
  test('AC-8: approval-pending result does not emit saved', async () => { patch.mockResolvedValue({ id: 'apr-1', permissionKey: 'project.update', status: 'pending' }); const { app } = mountCard(); await press(app, 'settings-dispatch-save'); expect(app.emitted('saved')).toHaveLength(0); app.unmount() })
  test('AC-9: rejected save toasts extracted API error', async () => { patch.mockRejectedValue(new Error('forbidden')); const { app, toast } = mountCard(); await press(app, 'settings-dispatch-save'); expect(toast.errors).toContain('forbidden'); app.unmount() })
  test('AC-10: save is disabled without project.update', () => { held = false; const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-save"]')?.props.disabled).toBe(true); app.unmount() })
  test('AC-11: token input is disabled without project.update', () => { held = false; const { app } = mountCard(); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-disabled']).toBe(true); app.unmount() })
  test('AC-12: failed runner load leaves suggestions empty', async () => { options = { profileOptions: { value: [] }, profileDescriptions: { value: {} } }; load.mockRejectedValue(new Error('offline')); const { app } = mountCard(); await Promise.resolve(); await Promise.resolve(); expect(load).toHaveBeenCalledTimes(1); expect(app.one('[data-testid="settings-dispatch-profiles"]')?.props['data-suggestions']).toBe('[]'); app.unmount() })
  test('AC-13: prop changes resynchronize recommendations', async () => { const { app } = mountCard(); app.setProps({ project: { slug: 'web', recommendedProfiles: ['codex'] } }); await flush(); expect(modelOf(app)).toBe('["codex"]'); app.unmount() })

  /**
   * B1: the card's prop is the whole project row, so saving another settings card or toggling the thread-PR
   * setting hands it a new object whose chain is unchanged. That refresh must not throw away typed names.
   */
  test('B1: an unrelated project refresh keeps the edited chain', async () => {
    const { app } = mountCard()
    await editChain(app, ['codex'])
    app.setProps({ project: { slug: 'web', recommendedProfiles: ['native'], threadPrKodaLink: true } })
    await flush()
    expect(modelOf(app)).toBe('["codex"]')
    expect(app.one('[data-testid="settings-dispatch-conflict"]')).toBeUndefined()
    app.unmount()
  })

  test('B1: a changed recommendation never silently discards edits; it offers the new chain', async () => {
    const { app } = mountCard()
    await editChain(app, ['codex'])
    app.setProps({ project: { slug: 'web', recommendedProfiles: ['native', 'fast'] } })
    await flush()
    expect(modelOf(app)).toBe('["codex"]')
    expect(textOfId(app, 'settings-dispatch-conflict')).toContain('native, fast')
    await press(app, 'settings-dispatch-conflict-apply')
    await flush()
    expect(modelOf(app)).toBe('["native","fast"]')
    expect(app.one('[data-testid="settings-dispatch-conflict"]')).toBeUndefined()
    app.unmount()
  })

  test('B1: a refresh after our own save is not a conflict', async () => {
    const { app } = mountCard()
    await editChain(app, ['codex'])
    await press(app, 'settings-dispatch-save')
    app.setProps({ project: { slug: 'web', recommendedProfiles: ['codex'] } })
    await flush()
    expect(modelOf(app)).toBe('["codex"]')
    expect(app.one('[data-testid="settings-dispatch-conflict"]')).toBeUndefined()
    app.unmount()
  })

  test('B1: typing the offered chain resolves the conflict by hand', async () => {
    const { app } = mountCard()
    await editChain(app, ['codex'])
    app.setProps({ project: { slug: 'web', recommendedProfiles: ['native', 'fast'] } })
    await flush()
    expect(app.one('[data-testid="settings-dispatch-conflict"]')).toBeDefined()
    await editChain(app, ['native', 'fast'])
    expect(app.one('[data-testid="settings-dispatch-conflict"]')).toBeUndefined()
    app.unmount()
  })

  /**
   * B3: the editor is a vee-validate form with a zod chain schema (.nax/rules/web.md), so a name or a chain the
   * API would refuse is answered next to the input instead of by an API-error toast.
   */
  test('B3: an invalid profile name is refused in the form, not sent', async () => {
    const { app, toast } = mountCard()
    await editChain(app, ['a/b'])
    expect(textOfId(app, 'settings-dispatch-profiles-error')).toContain('Profile names use letters, digits, dot, dash or underscore')
    await press(app, 'settings-dispatch-save')
    expect(patch).not.toHaveBeenCalled()
    expect(toast.errors).toHaveLength(0)
    app.unmount()
  })

  test('B3: a chain over eight profiles is refused in the form', async () => {
    const { app } = mountCard()
    await editChain(app, ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'])
    expect(textOfId(app, 'settings-dispatch-profiles-error')).toContain('At most 8 profiles')
    await press(app, 'settings-dispatch-save')
    expect(patch).not.toHaveBeenCalled()
    app.unmount()
  })

  test('B3: a duplicate profile is refused in the form', async () => {
    const { app } = mountCard()
    await editChain(app, ['native', 'native'])
    expect(textOfId(app, 'settings-dispatch-profiles-error')).toContain('Each profile can appear once')
    await press(app, 'settings-dispatch-save')
    expect(patch).not.toHaveBeenCalled()
    app.unmount()
  })

  test('B3: the error clears once the chain is valid again', async () => {
    const { app } = mountCard()
    await editChain(app, ['a/b'])
    expect(app.one('[data-testid="settings-dispatch-profiles-error"]')).toBeDefined()
    await editChain(app, ['codex'])
    expect(app.one('[data-testid="settings-dispatch-profiles-error"]')).toBeUndefined()
    await press(app, 'settings-dispatch-save')
    expect(patch).toHaveBeenCalledWith('/projects/web', { recommendedProfiles: ['codex'] })
    app.unmount()
  })
})
