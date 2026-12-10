import { describe, expect, jest, test } from '@jest/globals'
import { defineComponent } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, settingsPageCardsStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { ToastRecorder } from '../helpers/fleet-harness'
import { fakeAsyncData } from '../helpers/permission-nav'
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
    ? jest.fn(async () => loaded)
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
