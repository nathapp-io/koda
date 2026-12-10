import { describe, expect, jest, test } from '@jest/globals'
import { defineComponent } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, settingsPageCardsStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { ToastRecorder } from '../helpers/fleet-harness'
import { fakeAsyncData, projectPermissionsStub } from '../helpers/permission-nav'
import { ApiError, extractApiError } from '../../composables/useApi'

/**
 * pr-commands US-017 (PUBLISH-ENH-1): the project settings page's "Link to koda in thread PRs" toggle.
 *
 * The page is mounted for real (no DOM: tests/helpers/mount-sfc.ts) with the shadcn primitives stubbed and the cards
 * the project tab renders away, so the assertion is about the toggle itself: what the loaded project's
 * `threadPrKodaLink` puts on screen (AC-13) and what changing it sends through the project update call (AC-14).
 */

const pageFile = webFile('pages', '[project]', 'settings.vue')

/** A card the project tab renders that this spec does not assert on. */
const inert = (name: string): ReturnType<typeof defineComponent> => defineComponent({ name, setup: () => () => null })

/** The loaded project: only the fields the page and this toggle read. */
const project = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'p1',
  name: 'Web',
  slug: 'web',
  key: 'WEB',
  webEnabled: false,
  webSearchBackend: null,
  webSearchBaseUrl: null,
  threadPrKodaLink: true,
  ...over,
})

interface MountOptions {
  project?: Record<string, unknown>
  /** A refusal the PATCH answers with, so the failure path can be observed. */
  patchError?: unknown
  /** What the PATCH answers with (the saved project by default): a 202 summary exercises the pending path. */
  patchResult?: unknown
  /**
   * The project-scope keys `/me/permissions?project=web` answers. The default is the one key the route needs, which is
   * what a custom role granting `project.update` alone answers; `[]` is a read-only member.
   */
  permissions?: readonly string[]
}

interface SettingsPage {
  app: Mounted
  patch: jest.Mock
  get: jest.Mock
  toasts: ToastRecorder
  settle: () => Promise<void>
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Promise.resolve()
  }
}

function mountPage(over: MountOptions = {}): SettingsPage {
  const loaded = project(over.project)
  const get = jest.fn(async (path: string) => {
    if (path === '/projects/web') return loaded
    return {}
  })
  const patch = over.patchError === undefined
    ? jest.fn(async () => over.patchResult ?? loaded)
    : jest.fn(async () => { throw over.patchError })
  const toasts = toastRecorder()
  const app = mountSfc(pageFile, {
    components: {
      ...uiStubs,
      SettingsProjectCard: inert('StubSettingsProjectCard'),
      SettingsDangerZoneCard: inert('StubSettingsDangerZoneCard'),
    },
    alias: { ...settingsPageCardsStub },
    globals: {
      useApi: () => ({ $api: { get, patch } }),
      useI18n: () => enI18n(),
      useAppToast: () => toasts,
      // branch fix B4: the switch is gated on `project.update`, read through the real key shape (never a role name).
      useProjectPermissions: () => projectPermissionsStub(over.permissions ?? ['project.update']),
      useRoute: () => ({ params: { project: 'web' }, query: {} }),
      useRouter: () => ({ replace: jest.fn(async () => undefined) }),
      // Two reads: the VCS connection (not under test, answered empty) and the project itself.
      useAsyncData: (key: string, handler: () => Promise<unknown>) => key.startsWith('project-')
        ? fakeAsyncData(key, handler)
        : { data: { value: null }, pending: { value: false }, error: { value: null }, refresh: jest.fn(async () => undefined) },
    },
  })
  return { app, patch, get, toasts, settle }
}

/** The toggle, or undefined when the page rendered none. */
const toggle = (app: Mounted): FakeNode | undefined => app.one('[data-testid="project-thread-pr-koda-link"]')

/** Flip the toggle the way a click does: the Switch's own `update:checked` handler. */
function flip(app: Mounted, value: boolean): void {
  const node = toggle(app)
  expect(node).toBeDefined()
  const update = node?.props['onUpdate:checked'] as ((next: boolean) => void) | undefined
  expect(typeof update).toBe('function')
  update?.(value)
}

describe('US-017 AC-13: the toggle renders from threadPrKodaLink', () => {
  test('AC-13: a project whose threadPrKodaLink is true shows the toggle on', async () => {
    const m = mountPage({ project: { threadPrKodaLink: true } })
    await m.settle()

    const node = toggle(m.app)
    expect(node).toBeDefined()
    expect(node?.props.checked).toBe(true)
    expect(m.app.text()).toContain('Link to koda in thread PRs')
    m.app.unmount()
  })

  test('AC-13: a project whose threadPrKodaLink is false shows the toggle off', async () => {
    const m = mountPage({ project: { threadPrKodaLink: false } })
    await m.settle()

    expect(toggle(m.app)?.props.checked).toBe(false)
    m.app.unmount()
  })
})

describe('US-017 AC-14: changing the toggle saves through the project update call', () => {
  test('AC-14: switching the toggle off PATCHes { threadPrKodaLink: false } to the project', async () => {
    const m = mountPage({ project: { threadPrKodaLink: true } })
    await m.settle()

    flip(m.app, false)
    await m.settle()

    expect(m.patch).toHaveBeenCalledTimes(1)
    expect(m.patch).toHaveBeenCalledWith('/projects/web', { threadPrKodaLink: false })
    m.app.unmount()
  })

  test('AC-14: switching it back on PATCHes { threadPrKodaLink: true }', async () => {
    const m = mountPage({ project: { threadPrKodaLink: false } })
    await m.settle()

    flip(m.app, true)
    await m.settle()

    expect(m.patch).toHaveBeenCalledWith('/projects/web', { threadPrKodaLink: true })
    m.app.unmount()
  })

  test('AC-14: a refused save is surfaced with extractApiError and leaves the project untouched', async () => {
    const refusal = new ApiError(403, 'Forbidden resource')
    const m = mountPage({ project: { threadPrKodaLink: true }, patchError: refusal })
    await m.settle()

    flip(m.app, false)
    await m.settle()

    expect(m.patch).toHaveBeenCalledTimes(1)
    expect(m.toasts.errors).toEqual([extractApiError(refusal)])
    m.app.unmount()
  })
})

/**
 * branch fix B4 (AC-13): the switch saves through `PATCH /projects/:slug`, which requires `project.update`. The gate
 * reads that key and no role name, so a custom role granting it alone works and a read-only member cannot attempt the
 * write — while still reading the stored value.
 */
describe('US-017 AC-13: the toggle needs project.update', () => {
  test('AC-13: a viewer without project.update sees the stored value disabled and a read-only note', async () => {
    const m = mountPage({ project: { threadPrKodaLink: true }, permissions: [] })
    await m.settle()

    const node = toggle(m.app)
    expect(node).toBeDefined()
    expect(node?.props.checked).toBe(true)
    expect(node?.props.disabled).toBe(true)
    expect(m.app.text()).toContain('You do not have permission to change this setting.')
    m.app.unmount()
  })

  test('AC-13: a flip attempted without project.update sends no PATCH', async () => {
    const m = mountPage({ project: { threadPrKodaLink: true }, permissions: [] })
    await m.settle()

    flip(m.app, false)
    await m.settle()

    expect(m.patch).not.toHaveBeenCalled()
    expect(m.toasts.successes).toEqual([])
    expect(toggle(m.app)?.props.checked).toBe(true)
    m.app.unmount()
  })

  test('AC-13: a custom role holding project.update alone leaves the toggle usable', async () => {
    // The keys, not the role: `project.update` is the only key this control asks for, so a role that grants only it
    // (no developer-editor role behind it) unlocks the switch and its save.
    const m = mountPage({ project: { threadPrKodaLink: true }, permissions: ['project.update'] })
    await m.settle()

    expect(toggle(m.app)?.props.disabled).toBe(false)
    expect(m.app.text()).not.toContain('You do not have permission to change this setting.')

    flip(m.app, false)
    await m.settle()

    expect(m.patch).toHaveBeenCalledWith('/projects/web', { threadPrKodaLink: false })
    m.app.unmount()
  })
})

/**
 * branch fix B5 (AC-14): the PATCH is approval-gated, so a 202 answers with an `ApprovalRequestSummary` — no project
 * saved, nothing changed. The page must say so with the request id instead of toasting an update that did not happen.
 */
describe('US-017 AC-14: a pending approval is reported as pending, not as saved', () => {
  const pendingSummary = { id: 'req-1', permissionKey: 'project.update', status: 'pending' }

  test('AC-14: a 202 pending answer shows the pending notice with its request id and no success toast', async () => {
    const m = mountPage({ project: { threadPrKodaLink: true }, patchResult: pendingSummary })
    await m.settle()

    flip(m.app, false)
    await m.settle()

    expect(m.patch).toHaveBeenCalledTimes(1)
    expect(m.toasts.successes).toEqual([])
    const notice = m.app.one('[data-testid="project-thread-pr-pending"]')
    expect(notice).toBeDefined()
    expect(notice === undefined ? '' : m.app.textOf(notice)).toBe(
      'This change is waiting for approval (request req-1). The setting has not changed until then.',
    )
    m.app.unmount()
  })

  test('AC-14: a pending answer leaves the switch on the stored value and re-reads nothing', async () => {
    const m = mountPage({ project: { threadPrKodaLink: true }, patchResult: pendingSummary })
    await m.settle()
    const readsAfterMount = m.get.mock.calls.filter(([path]) => path === '/projects/web').length

    flip(m.app, false)
    await m.settle()

    expect(toggle(m.app)?.props.checked).toBe(true)
    // No refresh: nothing was stored, so there is nothing new to read back.
    expect(m.get.mock.calls.filter(([path]) => path === '/projects/web').length).toBe(readsAfterMount)
    m.app.unmount()
  })

  test('AC-14: a saved project still toasts the update and shows no pending notice', async () => {
    const m = mountPage({ project: { threadPrKodaLink: true } })
    await m.settle()

    flip(m.app, false)
    await m.settle()

    expect(m.toasts.successes).toEqual(['Project updated successfully'])
    expect(m.app.one('[data-testid="project-thread-pr-pending"]')).toBeUndefined()
    m.app.unmount()
  })
})
