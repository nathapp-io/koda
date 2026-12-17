import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, i18nStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

const file = webFile('components', 'SettingsDangerZoneCard.vue')
const deleted = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
const push = jest.fn<(...args: unknown[]) => Promise<void>>(async () => undefined)
const success = jest.fn()
const error = jest.fn()

const confirm = jest.fn<(...args: unknown[]) => Promise<boolean>>(async () => true)

function mount(confirmed: boolean, reject = false, i18n: { t: (key: string, named?: Record<string, unknown>) => string; te: (key: string) => boolean } = i18nStub(), canDelete?: boolean) {
  confirm.mockResolvedValue(confirmed)
  deleted.mockImplementation(reject ? async () => { throw new Error('delete failed') } : async () => ({}))
  const toast = { ...toastRecorder(), success, error }
  return mountSfc(file, {
    // US-006: `canDelete` (project.delete) is optional; an omitted prop must keep the prior path.
    props: { project: { id: 'p1', name: 'Web', slug: 'web', key: 'WEB' }, ...(canDelete === undefined ? {} : { canDelete }) },
    components: uiStubs,
    alias: { '~/composables/useApi': apiModule },
    globals: {
      useApi: () => ({ $api: { delete: deleted } }),
      useI18n: () => i18n, useAppToast: () => toast,
      useRouter: () => ({ push }),
      useConfirm: () => ({ confirm }),
    },
  })
}

afterEach(() => { deleted.mockClear(); push.mockClear(); success.mockClear(); error.mockClear(); confirm.mockClear(); jest.restoreAllMocks() })

describe('SettingsDangerZoneCard', () => {
  test('AC-6: renders Danger zone and the Delete Project button', () => {
    const app = mount(true)
    expect(app.text()).toContain('projects.settings.dangerZone.title')
    const button = app.one('[data-testid="project-delete"]')
    expect(button).toBeDefined()
    expect(app.textOf(button as FakeNode)).toContain('projects.settings.delete')
    app.unmount()
  })

  test('AC-7: confirms, deletes the project, shows success and navigates home', async () => {
    const app = mount(true)
    await (app.one('[data-testid="project-delete"]')?.props.onClick as () => Promise<void>)()
    expect(confirm).toHaveBeenCalledWith({ title: 'projects.settings.deleteConfirmNamed', body: 'projects.settings.deleteConfirmNamedBody', confirmLabel: 'projects.settings.delete', destructive: true })
    expect(deleted).toHaveBeenCalledWith('/projects/web')
    expect(success).toHaveBeenCalledWith('projects.settings.deleted')
    expect(push).toHaveBeenCalledWith('/')
    app.unmount()
  })

  /**
   * US-007 AC-5 (finding 12-01): the confirmation names the project it deletes. Mounted with the real
   * en.json copy so the assertion reads the sentence an administrator sees, interpolated — and so an
   * unreplaced `{name}` / `{slug}` placeholder cannot pass.
   */
  test('US-007 AC-5: delete confirms with the project name and slug in a destructive prompt', async () => {
    const app = mount(true, false, enI18n())
    await (app.one('[data-testid="project-delete"]')?.props.onClick as () => Promise<void>)()
    const copy = enI18n()
    expect(confirm).toHaveBeenCalledWith({
      title: copy.t('projects.settings.deleteConfirmNamed', { name: 'Web' }),
      body: copy.t('projects.settings.deleteConfirmNamedBody', { slug: 'web' }),
      confirmLabel: copy.t('projects.settings.delete'),
      destructive: true,
    })
    const options = confirm.mock.calls.at(-1)?.[0] as { title: string; body: string; destructive: boolean }
    expect(options.title).toContain('Web')
    expect(options.title).not.toContain('{')
    expect(options.body).toContain('web')
    expect(options.body).not.toContain('{')
    expect(options.destructive).toBe(true)
    app.unmount()
  })

  test('AC-8: does not delete when confirmation is declined', async () => {
    const app = mount(false)
    await (app.one('[data-testid="project-delete"]')?.props.onClick as () => Promise<void>)()
    expect(deleted).not.toHaveBeenCalled()
    app.unmount()
  })

  test('AC-9: reports delete errors without navigating', async () => {
    const app = mount(true, true)
    await (app.one('[data-testid="project-delete"]')?.props.onClick as () => Promise<void>)()
    expect(error).toHaveBeenCalledWith('delete failed')
    expect(push).not.toHaveBeenCalled()
    app.unmount()
  })

  test('US-006: without canDelete the danger zone and its Delete Project button are not rendered', () => {
    const app = mount(true, false, i18nStub(), false)
    expect(app.one('[data-testid="project-delete"]')).toBeUndefined()
    expect(app.one('[data-testid="settings-danger-zone"]')).toBeUndefined()
    expect(app.text()).not.toContain('projects.settings.delete')
    app.unmount()
  })

  test('US-006: with canDelete the Delete Project button is rendered', () => {
    const app = mount(true, false, i18nStub(), true)
    expect(app.one('[data-testid="project-delete"]')).toBeDefined()
    app.unmount()
  })
})
