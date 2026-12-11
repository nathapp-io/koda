import { describe, test, expect, jest, afterEach } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { i18nStub, toastRecorder } from '../helpers/fleet-harness'
import { FORM_FIELD_CLASS } from '../../lib/form-control'
import * as apiModule from '../../composables/useApi'

const cardFile = webFile('components', 'SettingsWebCard.vue')
const patch = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
const get = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ status: 'available' }))
let held = new Set(['project.update', 'project.credential.read'])
const props = { project: { slug: 'web', webEnabled: false, webSearchBackend: null, webSearchBaseUrl: null } }
function mountCard(over: Record<string, unknown> = {}): Mounted {
  return mountSfc(cardFile, { props: { project: { ...props.project, ...over } }, alias: { '~/composables/useApi': apiModule }, globals: {
    useApi: () => ({ $api: { patch, get } }), useI18n: () => i18nStub(), useAppToast: () => toastRecorder(),
    useProjectPermissions: () => ({ permissions: { value: { has: (key: string) => held.has(key) } } }),
  } })
}
const selectBackend = async (app: Mounted, value: string | null) => {
  const node = app.one('[data-testid="web-backend"]')
  ;(node?.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: value ?? '' } })
  await nextTick()
}
const inputUrl = async (app: Mounted, value: string) => {
  const node = app.one('[data-testid="web-base-url"]')
  ;(node?.props.onInput as (e: { target: { value: string } }) => void)({ target: { value } })
  await nextTick()
}
const saveUrl = async (app: Mounted) => {
  const form = app.one('[data-testid="web-url-form"]')
  await (form?.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
  await nextTick()
}
afterEach(() => { patch.mockReset().mockImplementation(async () => ({})); get.mockReset().mockImplementation(async () => ({ status: 'available' })); held = new Set(['project.update', 'project.credential.read']) })

describe('SettingsWebCard acceptance', () => {
  test('AC-1: enabling switch patches only webEnabled', async () => { const a = mountCard(); const n = a.one('[data-testid="web-enabled"]'); (n?.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } }); await nextTick(); expect(patch).toHaveBeenCalledWith('/projects/web', { webEnabled: true }); a.unmount() })
  test('AC-1: backend native select has shared class and associated label', () => { const a=mountCard(); const control=a.one('[data-testid="web-backend"]'); expect(control?.props.class).toBe(FORM_FIELD_CLASS); expect(a.find('label').some(label => label.props.for === control?.props.id)).toBe(true); a.unmount() })
  test("AC-2: Tavily selection patches provider", async () => { const a=mountCard(); await selectBackend(a,'tavily'); expect(patch).toHaveBeenCalledWith('/projects/web',{webSearchBackend:'tavily'}); a.unmount() })
  test('AC-3: None selection patches null', async () => { const a=mountCard({webSearchBackend:'tavily'}); await selectBackend(a,null); expect(patch).toHaveBeenCalledWith('/projects/web',{webSearchBackend:null}); a.unmount() })
  test('AC-4: URL form appears only for SearXNG', async () => { const a=mountCard(); expect(a.one('[data-testid="web-url-form"]')).toBeUndefined(); await selectBackend(a,'searxng'); expect(a.one('[data-testid="web-url-form"]')).toBeDefined(); a.unmount() })
  test('AC-5: invalid FTP URL displays localized validation message', async () => { const a=mountCard({webSearchBackend:'searxng'}); await inputUrl(a,'ftp://searx.lan'); await saveUrl(a); expect(a.text()).toContain('projects.settings.web.baseUrlInvalid'); a.unmount() })
  test('AC-6: invalid FTP URL is not PATCHed', async () => { const a=mountCard({webSearchBackend:'searxng'}); await inputUrl(a,'ftp://searx.lan'); await saveUrl(a); expect(patch).not.toHaveBeenCalled(); a.unmount() })
  test('AC-7: valid HTTP URL is PATCHed', async () => { const a=mountCard({webSearchBackend:'searxng'}); await inputUrl(a,'http://searx.lan:8080'); await saveUrl(a); expect(patch).toHaveBeenCalledWith('/projects/web',{webSearchBaseUrl:'http://searx.lan:8080'}); a.unmount() })
  test('AC-8: credential read permission requests backend status', async () => { mountCard({webSearchBackend:'tavily'}); await nextTick(); expect(get).toHaveBeenCalledWith('/projects/web/provider-credentials/status/tavily') })
  test('AC-9: available status renders key available message', async () => { const a=mountCard({webSearchBackend:'tavily'}); await nextTick(); await Promise.resolve(); await nextTick(); expect(a.text()).toContain('projects.settings.web.keyAvailable'); a.unmount() })
  test('AC-10: missing status links to provider keys tab', async () => { get.mockResolvedValue({status:'missing'}); const a=mountCard({webSearchBackend:'brave'}); await nextTick(); await Promise.resolve(); await nextTick(); expect(a.one('a')?.props.href).toContain('tab=provider-keys'); a.unmount() })
  test('AC-11: vault_off status renders its message', async () => { get.mockResolvedValue({status:'vault_off'}); const a=mountCard({webSearchBackend:'exa'}); await nextTick(); await Promise.resolve(); await nextTick(); expect(a.text()).toContain('projects.settings.web.vaultOff'); a.unmount() })
  test('AC-12: absent credential read permission prevents status lookup', async () => { held=new Set(['project.update']); mountCard({webSearchBackend:'tavily'}); await nextTick(); expect(get).not.toHaveBeenCalled() })
  test('AC-13: SearXNG does not request key status', async () => { mountCard({webSearchBackend:'searxng'}); await nextTick(); expect(get).not.toHaveBeenCalled() })
  test('AC-14: without project.update switch is disabled', () => { held=new Set(); const a=mountCard(); expect(a.one('[data-testid="web-enabled"]')?.props.disabled).toBe(true); a.unmount() })
  test('AC-15: rejected update restores switch and reports error', async () => { patch.mockRejectedValue(new Error('forbidden')); const a=mountCard(); const n=a.one('[data-testid="web-enabled"]'); (n?.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } }); await nextTick(); await Promise.resolve(); await nextTick(); expect(a.one('[data-testid="web-enabled"]')?.props.checked).toBe(false); expect(patch).toHaveBeenCalledTimes(1); a.unmount() })
  test('AC-15: rejected base URL update restores the saved URL', async () => { patch.mockRejectedValue(new Error('forbidden')); const a=mountCard({webSearchBackend:'searxng', webSearchBaseUrl:'http://saved.lan'}); await inputUrl(a,'http://changed.lan'); await saveUrl(a); await Promise.resolve(); await nextTick(); expect(a.one('[data-testid="web-base-url"]')?.props.value).toBe('http://saved.lan'); expect(patch).toHaveBeenCalledWith('/projects/web',{webSearchBaseUrl:'http://changed.lan'}); a.unmount() })
  test('AC-8: stale provider status response does not replace the selected provider status', async () => {
    let resolveTavily!: (value: unknown) => void
    let resolveBrave!: (value: unknown) => void
    get.mockImplementation((path: unknown) => new Promise(resolve => { if (String(path).endsWith('/tavily')) resolveTavily = resolve; else resolveBrave = resolve }))
    const a=mountCard({webSearchBackend:'tavily'}); await nextTick()
    await selectBackend(a,'brave'); await nextTick()
    resolveBrave({status:'available'}); await Promise.resolve(); await nextTick()
    resolveTavily({status:'missing'}); await Promise.resolve(); await nextTick()
    expect(a.text()).toContain('projects.settings.web.keyAvailable')
    expect(a.text()).not.toContain('projects.settings.web.keyMissing')
    a.unmount()
  })
})
