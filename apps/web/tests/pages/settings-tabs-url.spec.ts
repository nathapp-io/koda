import { describe, expect, jest, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createI18n } from 'vue-i18n'
import { ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, enLocale, i18nStub, settingsPageCardsStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'

/** One translation lookup against the committed en.json, so an assertion reads the copy the browser would. */
function copyOf(key: string): string {
  const value = key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    enLocale,
  )
  expect(typeof value).toBe('string')
  return value as string
}

/**
 * R3-46: the open settings tab follows `?tab=` and a tab change replaces only that query value.
 * US-022: the page also consumes the MCP OAuth callback's params once on mount, which is why the
 * query is typed loosely (an array value must survive the rewrite) and the toast recorder is returned.
 */
function mountPage(
  query: Record<string, unknown>,
  projectState: { error?: unknown; keys?: string[] } = {},
  i18n: () => { t: (key: string, params?: Record<string, unknown>) => string } = () => i18nStub(),
) {
  const replace = jest.fn(async () => undefined)
  const toasts = toastRecorder()
  let call = 0
  const get = jest.fn(async () => project)
  const project = { id: 'p1', name: 'Web', slug: 'web', key: 'WEB' }
  const app = mountSfc(webFile('pages', '[project]', 'settings.vue'), {
    components: {
      ...uiStubs,
      SettingsProjectCard: uiStubs.Button, ProjectMembersPanel: uiStubs.Button, ProjectInvitesPanel: uiStubs.Button,
      SettingsProviderKeysCard: uiStubs.Button, SettingsMemoryCard: uiStubs.Button, SettingsVcsCard: uiStubs.Button,
      ProjectSkillsPanel: uiStubs.Button, SettingsKnowledgeCard: uiStubs.Button,
    },
    alias: { '~/composables/useApi': apiModule, ...settingsPageCardsStub },
    globals: {
      useApi: () => ({ $api: { get } }),
      useI18n: i18n, useAppToast: () => toasts,
      useProjectPermissions: () => projectPermissionsStub(projectState.keys ?? []),
      useRoute: () => ({ params: { project: 'web' }, query }),
      useRouter: () => ({ replace }),
      // First call: the VCS connection; second: the project.
      useAsyncData: () => {
        call += 1
        if (call === 1) return { data: ref(null), pending: ref(false), error: ref(null), refresh: jest.fn() }
        return { data: ref(projectState.error ? null : project), pending: ref(false), error: ref(projectState.error ?? null), refresh: jest.fn() }
      },
    },
  })
  return { app, replace, toasts, get }
}

const tabs = (app: ReturnType<typeof mountSfc>) => app.one('[data-stub="tabs"]')
/** The stub keeps the listener under whichever name the compiler emitted for `@update:model-value`. */
const onTabUpdate = (app: ReturnType<typeof mountSfc>): unknown => {
  const props = tabs(app)?.props ?? {}
  return props['onUpdate:modelValue'] ?? props['onUpdate:model-value']
}

describe('settings tab in the URL (R3-46)', () => {
  test('?tab=members opens the Members tab', () => {
    const { app } = mountPage({ tab: 'members' })
    const props = tabs(app)?.props ?? {}
    expect(props.modelValue ?? props['model-value']).toBe('members')
    app.unmount()
  })

  test('choosing a tab replaces only the tab value, keeping other query values', () => {
    const { app, replace } = mountPage({ tab: 'members', x: '1' })
    ;(onTabUpdate(app) as (value: string) => void)('memory')
    expect(replace).toHaveBeenCalledWith({ query: { x: '1', tab: 'memory' } })
    app.unmount()
  })

  test('choosing General drops the tab value from the URL', () => {
    const { app, replace } = mountPage({ tab: 'members', x: '1' })
    ;(onTabUpdate(app) as (value: string) => void)('project')
    expect(replace).toHaveBeenCalledWith({ query: { x: '1', tab: undefined } })
    app.unmount()
  })

  test('a failed project load shows an error on the Members tab too, not an empty panel', () => {
    const { app } = mountPage({ tab: 'members' }, { error: new Error('boom') })
    const members = app.find('[data-stub="tabs-content"]').find((node) => node.props.value === 'members')
    expect(members).toBeDefined()
    expect(members && app.find('[data-stub="error-state"]', members)).toHaveLength(1)
    app.unmount()
  })
})

/**
 * US-022 — the OAuth callback's return trip. The API redirects here with `mcpOAuth` (and, on failure,
 * `mcpOAuthError` and `mcpServer`); the page acknowledges the outcome once with a toast and then rewrites
 * the URL without those params, leaving every other key — and an array value — exactly as it arrived.
 */
describe('MCP OAuth callback on the settings page (US-022)', () => {
  /** The page mounted against the real en.json copy, so an assertion reads the message a person sees. */
  const mountWithCopy = (query: Record<string, unknown>) => mountPage(query, {}, () => enI18n())

  test('AC-8: ?mcpOAuth=connected shows the connected toast naming the server', () => {
    const { app, toasts } = mountWithCopy({ tab: 'project', mcpOAuth: 'connected', mcpServer: 'docs' })
    const message = copyOf('projects.settings.mcp.oauth.connectedToast').replace('{server}', 'docs')
    expect(message).not.toBe('projects.settings.mcp.oauth.connectedToast')
    expect(toasts.successes).toEqual([message])
    expect(toasts.errors).toEqual([])
    app.unmount()
  })

  test('AC-9: ?mcpOAuth=failed&mcpOAuthError=wrong_user shows that error toast', () => {
    const { app, toasts } = mountWithCopy({ mcpOAuth: 'failed', mcpOAuthError: 'wrong_user', mcpServer: 'docs' })
    expect(toasts.errors).toEqual([copyOf('projects.settings.mcp.oauth.error.wrong_user')])
    expect(toasts.successes).toEqual([])
    app.unmount()
  })

  test('AC-10: an unknown mcpOAuthError shows the generic error toast', () => {
    const { app, toasts } = mountWithCopy({ mcpOAuth: 'failed', mcpOAuthError: 'bogus' })
    expect(toasts.errors).toEqual([copyOf('projects.settings.mcp.oauth.error.generic')])
    app.unmount()
  })

  test('every fixed callback error maps to its own message', () => {
    for (const code of ['expired', 'wrong_user', 'refused', 'not_found'] as const) {
      const { app, toasts } = mountWithCopy({ mcpOAuth: 'failed', mcpOAuthError: code })
      expect(toasts.errors).toEqual([copyOf(`projects.settings.mcp.oauth.error.${code}`)])
      app.unmount()
    }
  })

  test('AC-11: after the toast the page rewrites the URL without the callback params', () => {
    const { app, toasts, replace } = mountWithCopy({ tab: 'project', mcpOAuth: 'connected', mcpServer: 'docs' })
    expect(toasts.successes).toHaveLength(1)
    expect(replace).toHaveBeenCalledWith({ query: { tab: 'tools' } })
    expect(replace).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test('AC-11: every unrelated query value survives, arrays included, and Tools opens', () => {
    const { app, replace } = mountWithCopy({ x: ['1', '2'], y: 'kept', mcpOAuth: 'failed', mcpOAuthError: 'expired', mcpServer: 'docs' })
    expect(replace).toHaveBeenCalledWith({ query: { x: ['1', '2'], y: 'kept', tab: 'tools' } })
    app.unmount()
  })

  test('an explicit non-General tab survives MCP callback cleanup', () => {
    const { app, replace } = mountWithCopy({ tab: 'members', mcpOAuth: 'connected', mcpServer: 'docs' })
    expect(replace).toHaveBeenCalledWith({ query: { tab: 'members' } })
    app.unmount()
  })

  test('AC-12: without mcpOAuth there is no toast and no rewrite', () => {
    // The control half proves the harness does observe a toast when there is one, so the absence below is
    // the page declining to acknowledge an outcome, not the assertion being blind to it.
    const withOutcome = mountWithCopy({ tab: 'project', mcpOAuth: 'connected', mcpServer: 'docs' })
    expect(withOutcome.toasts.successes).toHaveLength(1)
    withOutcome.app.unmount()

    const { app, toasts, replace } = mountWithCopy({ tab: 'members' })
    expect(toasts.calls).toEqual([])
    expect(replace).not.toHaveBeenCalled()
    app.unmount()
  })

  test('an mcpOAuth that is neither connected nor failed is not an outcome', () => {
    const withOutcome = mountWithCopy({ mcpOAuth: 'connected', mcpServer: 'docs' })
    expect(withOutcome.toasts.successes).toHaveLength(1)
    withOutcome.app.unmount()

    const { app, toasts, replace } = mountWithCopy({ mcpOAuth: 'bogus', mcpServer: 'docs' })
    expect(toasts.calls).toEqual([])
    expect(replace).not.toHaveBeenCalled()
    app.unmount()
  })

  test('the params are consumed once: the rewrite does not toast again', () => {
    // The page reads the query at mount; the replace it issues must not re-enter that read, which would
    // toast a second time on a page that keeps the URL in sync with the route.
    const { app, toasts } = mountWithCopy({ tab: 'project', mcpOAuth: 'connected', mcpServer: 'docs' })
    expect(toasts.calls).toHaveLength(1)
    app.unmount()
  })

  test('every message the callback renders resolves through the real translator in both locales', () => {
    // `enI18n` above resolves against the JSON tree; this is the installed translator, which also refuses a
    // message whose syntax it cannot compile (the app-error-page spec's reason for checking the same way).
    const messages = Object.fromEntries(
      (['en', 'zh'] as const).map((locale) => [locale, JSON.parse(readFileSync(join(__dirname, '../../i18n/locales', `${locale}.json`), 'utf-8'))]),
    )
    for (const locale of ['en', 'zh'] as const) {
      const i18n = createI18n({ legacy: false, locale, fallbackLocale: 'en', messages, missingWarn: false, fallbackWarn: false })
      expect(i18n.global.t('projects.settings.mcp.oauth.connectedToast', { server: 'docs' })).toContain('docs')
      for (const code of ['expired', 'wrong_user', 'refused', 'not_found', 'generic'] as const) {
        expect(i18n.global.t(`projects.settings.mcp.oauth.error.${code}`)).not.toContain('.oauth.error.')
      }
    }
  })
})

describe('the Secrets tab', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  test('reads the repo choices only when it is the open tab', async () => {
    const closed = mountPage({ tab: 'members' }, { keys: ['fleet.repo.read'] })
    const open = mountPage({ tab: 'secrets' }, { keys: ['fleet.repo.read'] })
    await settle()
    expect(closed.get).not.toHaveBeenCalled()
    expect(open.get).toHaveBeenCalledWith('/projects/web/fleet/repos', { query: { size: '100' } })
    closed.app.unmount()
    open.app.unmount()
  })

  test('without fleet.repo.read it reads no repos and toasts nothing', async () => {
    const { app, get, toasts } = mountPage({ tab: 'secrets' })
    await settle()
    expect(get).not.toHaveBeenCalled()
    expect(toasts.errors).toEqual([])
    app.unmount()
  })
})
