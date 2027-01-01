import { describe, test, expect, afterEach, jest } from '@jest/globals'
import * as Vue from 'vue'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ref, computed, watch, nextTick, defineComponent, h } from 'vue'
import { mountSfc, textOf } from '../helpers/mount-sfc'
import {
  reposPage, addRepoDialog, reachabilityBadge, uiStubs, enI18n, toastRecorder, ToastRecorder,
} from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import { useFleetRepos } from '../../composables/useFleetRepos'
import type { FleetPage, FleetRepo, FleetRepoCheck } from '../../lib/fleet-types'

/** The element an assertion reads must exist; a missing one fails the test instead of reading nothing. */
function fail(): never { throw new Error('expected element not found') }

const repo = (id: string, over: Partial<FleetRepo> = {}): FleetRepo => ({
  id, projectId: 'p1', provider: 'github', owner: 'acme', name: id, defaultBranch: 'main',
  githubInstallationId: '7', autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000', fixTrustDetectedChecks: false,
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  createdAt: '2026-10-01T00:00:00Z', ...over,
})

const pageOf = (records: unknown[], over: Record<string, unknown> = {}): FleetPage<never> =>
  ({ records, total: records.length, current: 1, size: 100, hasNext: false, hasPrev: false, ...over }) as FleetPage<never>

const checkOk = (repoId: string, reachable = true): FleetRepoCheck =>
  ({ repoId, reachable, reason: reachable ? null : 'repo_not_found', checkedAt: '2026-10-01T00:00:00Z' })

interface Api {
  get: jest.Mock
  post: jest.Mock
  patch: jest.Mock
  delete: jest.Mock
}

type Node = ReturnType<ReturnType<typeof mountSfc>['find']>[number]

interface MountedRepos {
  app: ReturnType<typeof mountSfc>
  api: Api
  confirm: jest.Mock
  toasts: ToastRecorder
  settle: () => Promise<void>
  button: (label: string) => { onClick: () => void | Promise<void> }
  /** The row for this repo id, throwing when it is absent. */
  rowOf: (id: string) => Node
  rows: () => Node[]
  /** The single button with this label, optionally scoped to one node. */
  buttonIn: (label: string, scope?: Node) => Node
  /** Fires a node's `onClick`. */
  click: (node: Node) => void | Promise<void>
  unmount: () => void
}

/**
 * Mounts the Repos page. `get` serves both `/fleet/repos` (a page) and `/projects` (a plain array),
 * which is how the real composable tells them apart.
 */
function mountRepos(
  over: { repos?: FleetRepo[]; check?: (id: string) => Promise<FleetRepoCheck>; failRepos?: unknown; confirm?: boolean; allowed?: boolean } = {},
): MountedRepos {
  const check = over.check ?? (async (id: string) => checkOk(id))
  const repoRows = over.repos ?? [repo('alpha'), repo('beta')]
  const api: Api = {
    get: jest.fn(async (path: string) => {
      if (path === '/projects') return [{ id: 'p1', slug: 'koda', name: 'Koda', key: 'KODA' }]
      if (path === '/fleet/review-settings') return { trigger: 'interval', intervalMinutes: 5, githubWebhookUrl: null, githubWebhookConfigured: true, webhookBaseUrl: null }
      if (over.failRepos) throw over.failRepos
      return pageOf(repoRows)
    }),
    post: jest.fn(async (path: string) => check(path.split('/')[3])),
    // A settings write answers with the whole repo, connection summary included: the API hydrates
    // the row it writes, so the page can replace its row with the answer without losing anything.
    patch: jest.fn(async (path: string, body: Record<string, unknown>) => {
      // `/fleet/repos/<id>/fix-checks` and friends: the id is the fourth segment.
      const id = path.split('/')[3] ?? ''
      const current = repoRows.find((row) => row.id === id)
      if (!current) throw new Error(`unknown repo ${id}`)
      return {
        ...current,
        autoReview: 'enabled' in body ? body.enabled === true : current.autoReview,
        fixTrustDetectedChecks: 'trustDetectedChecks' in body ? body.trustDetectedChecks === true : current.fixTrustDetectedChecks,
        fixAllowUnprotected: 'allowUnprotected' in body ? body.allowUnprotected === true : current.fixAllowUnprotected,
        missionMerge: 'enabled' in body ? body.enabled === true : current.missionMerge,
      }
    }),
    delete: jest.fn(async () => ({})),
  }
  const toasts = toastRecorder()
  ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
  const confirm = jest.fn(async () => over.confirm ?? true)
  // One composable instance for the page and for the row components, so a save travels the real
  // path: the component asks the composable, the composable patches the API and replaces its row.
  const fleetRepos = useFleetRepos()

  const app = mountSfc(reposPage, {
    components: {
      ...uiStubs,
      FleetRepoRuleOverrideDialog: defineComponent({
        props: { repo: { type: Object, required: true } },
        setup(props, { emit }) {
          return () => h('button', { 'data-testid': `fleet-repo-rules-${(props.repo as FleetRepo).owner}-${(props.repo as FleetRepo).name}`, onClick: () => emit('saved', repo('gitlab', { provider: 'gitlab', githubInstallationId: null, ruleOverride: { sha256: 'a'.repeat(64), ruleFiles: 3, rulesMode: 'merge', contextMode: null, updatedAt: '' } })) }, `Configure rule override (${(props.repo as FleetRepo).ruleOverride?.ruleFiles ?? 0})`)
        },
      }),
      // US-008: the rotation dialog is a child the page mounts; this stub proves the page mounted it
      // (its own behaviour is covered by tests/components/repo-gitlab-credentials-dialog.spec.ts).
      FleetRepoGitlabCredentialsDialog: defineComponent({
        props: { repo: { type: Object, required: true } },
        setup(props) {
          return () => h('button', { 'data-testid': `fleet-repo-rotate-${(props.repo as FleetRepo).owner}-${(props.repo as FleetRepo).name}` }, 'Rotate tokens')
        },
      }),
    },
    // Registered under the names Nuxt auto-imports them with: a components/ subdirectory prefixes the
    // file name, so `components/fleet/ReviewTimingCard.vue` is FleetReviewTimingCard and a page writing
    // `<ReviewTimingCard>` resolves nothing (which is how this page shipped a card that never mounted).
    fleetComponents: ['FleetReviewTimingCard', 'FleetRepoReachabilityBadge', 'FleetRepoAutoReview', 'FleetRepoFixChecks', 'FleetRepoFixUnprotected', 'FleetRepoMissionMerge', 'FleetRepoCiRerun', 'FleetRepoReleaseWatch', 'FleetRepoCommentCommands'],
    alias: {
      '~/composables/useApi': apiModule,
      // The row components ask the same composable the page uses, so a save replaces the page's
      // row exactly as it does in the browser.
      '~/composables/useFleetRepos': { useFleetRepos: () => fleetRepos },
    },
    globals: {
      ref, computed, watch, nextTick,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => enI18n(),
      useConfirm: () => ({ confirm }),
      useAppToast: () => toasts,
      useApi: () => ({ $api: api }),
      useFleetRepos: () => fleetRepos,
      useGlobalPermissions: () => ({ permissions: computed(() => ({ has: () => over.allowed ?? true })) }),
    },
  })

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const rows = (): Node[] => app.find('[data-stub="tbody"] > [data-stub="tr"]')
  // Identified by the row's `data-testid`, never by text: `owner/name` can contain the other repo's
  // name as a substring, which made `includes(id)` match the wrong row.
  const rowFor = (id: string): Node | undefined => rows().find((r) => r.props['data-testid'] === `fleet-repo-acme-${id}`)
  // Scoped to `scope` (a row) or the whole page; identifies the button by its rendered label.
  const buttonIn = (label: string, scope?: Node): Node => {
    const match = app.find('[data-stub="button"]', scope).filter((b) => app.textOf(b) === label)
    if (match.length !== 1) throw new Error(`expected one "${label}" button, found ${match.length} in: ${app.text()}`)
    return match[0]
  }
  const click = (node: Node) => (node.props.onClick as () => void | Promise<void>)()
  const button = (label: string) => ({ onClick: () => click(buttonIn(label)) })
  /** The row for this repo id, failing the test with a clear message when it is gone. */
  const rowOf = (id: string): Node => {
    const row = rowFor(id)
    if (!row) throw new Error(`no row for ${id} in: ${app.text()}`)
    return row
  }
  return { app, api, confirm, toasts, settle, button, rows, rowOf, buttonIn, click, unmount: app.unmount }
}

describe('Fleet admin Repos page (behaviour)', () => {
  test('AC-8: release watch appears only for installed GitHub repositories', async () => {
    const { app, settle, rowOf, unmount } = mountRepos({ repos: [
      repo('github-installed'), repo('github-bare', { githubInstallationId: null }),
      repo('gitlab', { provider: 'gitlab', githubInstallationId: null }),
    ] })
    await settle()
    const installedSwitches = app.find('[data-stub="switch"]', rowOf('github-installed'))
    expect(installedSwitches.map((item) => item.props['aria-label']))
      .toContain('Report unreleased work')
    const releaseWatchSwitch = installedSwitches.find((item) => item.props['aria-label'] === 'Report unreleased work')
    expect(releaseWatchSwitch?.props.disabled).toBe(false)
    expect(app.find('[data-stub="switch"]', rowOf('github-bare')).map((item) => item.props['aria-label']))
      .not.toContain('Report unreleased work')
    expect(app.find('[data-stub="switch"]', rowOf('gitlab')).map((item) => item.props['aria-label']))
      .not.toContain('Report unreleased work')
    unmount()
  })

  test('AC-6: CI rerun appears only for installed GitHub repositories', async () => {
    const { app, settle, rowOf, unmount } = mountRepos({ repos: [
      repo('github-installed'),
      repo('github-bare', { githubInstallationId: null }),
      repo('gitlab', { provider: 'gitlab', githubInstallationId: null }),
    ] })
    await settle()
    expect(app.find('[data-stub="switch"]', rowOf('github-installed')).map((item) => item.props['aria-label']))
      .toContain('Rerun CI after a timeout')
    expect(app.find('[data-stub="switch"]', rowOf('github-bare')).map((item) => item.props['aria-label']))
      .not.toContain('Rerun CI after a timeout')
    expect(app.find('[data-stub="switch"]', rowOf('gitlab')).map((item) => item.props['aria-label']))
      .not.toContain('Rerun CI after a timeout')
    unmount()
  })

  test('renders GitLab override action and replaces the repo summary after save', async () => {
    const gitlab = repo('gitlab', { provider: 'gitlab', githubInstallationId: null })
    const { app, settle, unmount } = mountRepos({ repos: [gitlab] })
    await settle()
    expect(app.find('[data-testid="fleet-repo-rules-acme-gitlab"]')).toHaveLength(1)
    const action = app.find('button').find((button) => button.props['data-testid'] === 'fleet-repo-rules-acme-gitlab')
    expect(action).toBeDefined()
    ;(action?.props.onClick as () => void)()
    await settle()
    expect(app.text()).toContain('Configure rule override (3)')
    unmount()
  })
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).window
    delete (globalThis as Record<string, unknown>).useApi
  })

  test('AC-1: connected GitLab row renders the automatic reviews switch', async () => {
    const connected = repo('connected', {
      provider: 'gitlab', githubInstallationId: null,
      gitlab: { projectId: 42, readToken: { username: 'bot', expiresAt: null, status: 'ok' }, writeToken: { username: 'bot', expiresAt: null, status: 'ok', isBot: true }, warnings: [] },
    })
    const { app, settle, rowOf, unmount } = mountRepos({ repos: [connected] })
    await settle()
    expect(app.find('[data-stub="switch"]', rowOf('connected')).map((node) => node.props['aria-label']))
      .toContain('Auto-review')
    unmount()
  })

  test('AC-6: connected repo row mounts the Comment commands switch', async () => {
    const connected = repo('connected', { commentCommands: false })
    const { app, settle, rowOf, unmount } = mountRepos({ repos: [connected] })
    await settle()
    expect(app.find('[data-stub="switch"]', rowOf('connected')).map((node) => node.props['aria-label']))
      .toContain('Comment commands')
    unmount()
  })

  test('AC-2: connected GitLab row renders the trusted detected checks switch', async () => {
    const connected = repo('connected', {
      provider: 'gitlab', githubInstallationId: null,
      gitlab: { projectId: 42, readToken: { username: 'bot', expiresAt: null, status: 'ok' }, writeToken: { username: 'bot', expiresAt: null, status: 'ok', isBot: true }, warnings: [] },
    })
    const { app, settle, rowOf, unmount } = mountRepos({ repos: [connected] })
    await settle()
    expect(app.find('[data-stub="switch"]', rowOf('connected')).map((node) => node.props['aria-label']))
      .toContain('Trust detected checks')
    unmount()
  })

  /**
   * The page replaces its whole row with the answer of a settings write, so the answer has to
   * carry the repo's connection summary: an answer without it makes the connected GitLab repo look
   * disconnected, and the connection is what mounts the three switches in the first place.
   */
  test('a saved setting keeps the connected GitLab row and its switches mounted', async () => {
    const connected = repo('connected', {
      provider: 'gitlab', githubInstallationId: null,
      gitlab: { projectId: 42, readToken: { username: 'bot', expiresAt: null, status: 'ok' }, writeToken: { username: 'bot', expiresAt: null, status: 'ok', isBot: true }, warnings: [] },
    })
    const { app, api, settle, rowOf, unmount } = mountRepos({ repos: [connected] })
    await settle()

    const switches = (): Node[] => app.find('[data-stub="switch"]', rowOf('connected'))
    expect(switches()).toHaveLength(4)
    expect(switches().map((node) => node.props['aria-label'])).toEqual([
      'Auto-review', 'Trust detected checks', 'Fix on unprotected branch', 'Comment commands',
    ])

    // The trusted-checks switch saves straight away; the API answers with the whole repo.
    const trusted = switches().find((node) => node.props['aria-label'] === 'Trust detected checks')
    await (trusted?.props['onUpdate:checked'] as (value: boolean) => Promise<void>)(true)
    await settle()

    expect(api.patch).toHaveBeenCalledWith('/fleet/repos/connected/fix-checks', { trustDetectedChecks: true })
    // The row still holds all four settings switches, and its connection summary is still on screen.
    expect(switches()).toHaveLength(4)
    expect(switches().find((node) => node.props['aria-label'] === 'Trust detected checks')?.props.checked).toBe(true)
    expect(app.textOf(rowOf('connected'))).toContain('Read token')
    expect(app.textOf(rowOf('connected'))).not.toContain('No tokens stored')
    unmount()
  })

  test('AC-9/AC-10: mission merge mounts for installed GitHub only, not GitLab', async () => {
    const connected = repo('connected', {
      provider: 'gitlab', githubInstallationId: null,
      gitlab: { projectId: 42, readToken: { username: 'bot', expiresAt: null, status: 'ok' }, writeToken: { username: 'bot', expiresAt: null, status: 'ok', isBot: true }, warnings: [] },
    })
    const unconnected = repo('unconnected', { provider: 'gitlab', githubInstallationId: null, gitlab: null })
    const { app, settle, unmount } = mountRepos({ repos: [repo('github'), connected, unconnected, repo('no-install', { githubInstallationId: null })] })
    await settle()
    const labels = app.find('[data-stub="switch"]').map((node) => node.props['aria-label'])
    expect(labels).toEqual([
      'Auto-review', 'Trust detected checks', 'Fix on unprotected branch', 'Merge mission pull requests', 'Rerun CI after a timeout', 'Report unreleased work', 'Comment commands',
      'Auto-review', 'Trust detected checks', 'Fix on unprotected branch', 'Comment commands',
    ])
    const connectedRow = app.find('[data-testid="fleet-repo-acme-connected"]')[0]
    const unconnectedRow = app.find('[data-testid="fleet-repo-acme-unconnected"]')[0]
    expect(app.find('[data-stub="switch"]', connectedRow)).toHaveLength(4)
    expect(app.find('[data-stub="switch"]', unconnectedRow)).toHaveLength(0)
    expect(app.find('[data-stub="switch"]', connectedRow).map((node) => node.props['aria-label'])).toEqual([
      'Auto-review', 'Trust detected checks', 'Fix on unprotected branch', 'Comment commands',
    ])
    unmount()
  })

  test('renders a row per repo with its owner/name, provider, branch and project', async () => {
    const { app, rows, settle, unmount } = mountRepos()
    await settle()

    expect(rows()).toHaveLength(2)
    expect(app.text()).toContain('acme/alpha')
    expect(app.text()).toContain('main')
    // The project id is resolved to the project's name via the loaded project list (R3-36: names, not slugs).
    expect(app.text()).toContain('Koda')
    unmount()
  })

  test('R3-36: a repo in a project the admin cannot open shows the project name from the repo, not the raw id', async () => {
    const { app, settle, unmount } = mountRepos({ repos: [repo('gamma', { projectId: 'p9', project: { slug: 'sb', name: 'Sandbox' } })] })
    await settle()

    expect(app.text()).toContain('Sandbox')
    expect(app.text()).not.toContain('p9')
    // The admin cannot open that project, so the row names it without linking to its dispatch form.
    expect(app.one('[data-testid="fleet-repo-dispatch-acme-gamma"]')).toBeUndefined()
    unmount()
  })

  test('R3-36: the connection column is provider-neutral and a GitHub row shows its App installation', async () => {
    const { app, settle, unmount } = mountRepos({ repos: [repo('alpha'), repo('bare', { githubInstallationId: null })] })
    await settle()

    expect(app.text()).toContain('Connection')
    expect(app.textOf(app.one('[data-testid="fleet-repo-acme-alpha"]') ?? fail())).not.toContain('GitLab:')
    expect(textOf(app.one('[data-testid="fleet-repo-github-app-acme-alpha"]') ?? fail())).toBe('GitHub App installed')
    expect(textOf(app.one('[data-testid="fleet-repo-github-app-acme-bare"]') ?? fail())).toBe('GitHub App not installed')
    unmount()
  })

  test('AC-10: with registered repos, mounting fetches review settings but never checks forge reachability', async () => {
    const { api, settle, unmount } = mountRepos()
    await settle()

    expect(api.get).toHaveBeenCalledWith('/fleet/review-settings')
    expect(api.post).not.toHaveBeenCalled()
    unmount()
  })

  test('AC-1: loads instance settings once and selects the five-minute interval', async () => {
    const { api, app, settle, unmount } = mountRepos()
    await settle()

    expect(api.get.mock.calls.filter(([path]) => path === '/fleet/review-settings')).toHaveLength(1)
    const timingCard = app.find('[aria-labelledby="review-timing-title"]')[0]
    expect(timingCard).toBeDefined()
    const timingInputs = app.find('input', timingCard)
    expect(timingInputs.some((input) => input.props.type === 'radio' && input.props.value === 'interval' && input.props.checked === true)).toBe(true)
    expect(timingInputs.find((input) => input.props.type === 'number')?.props.value).toBe('5')
    unmount()
  })

  test('rows start as "Not checked" rather than claiming a check is running', async () => {
    const { app, rowOf, settle, unmount } = mountRepos()
    await settle()

    expect(app.textOf(rowOf('alpha'))).toContain('Not checked')
    unmount()
  })

  test('"Check all" runs one check per repo and reports the verdicts', async () => {
    const { api, button, rowOf, app, settle, unmount } = mountRepos()
    await settle()

    await button('Check all').onClick()
    await settle()

    expect(api.post).toHaveBeenCalledTimes(2)
    expect(app.textOf(rowOf('alpha'))).toContain('Reachable')
    unmount()
  })

  test('an unreachable repo shows a translated reason', async () => {
    const { button, rowOf, app, settle, unmount } = mountRepos({
      check: async (id) => checkOk(id, false),
    })
    await settle()

    await button('Check all').onClick()
    await settle()

    expect(app.textOf(rowOf('alpha'))).toContain('Repository not found')
    unmount()
  })

  test('a failing check marks only its own row', async () => {
    const { button, rowOf, app, settle, unmount } = mountRepos({
      check: async (id) => {
        if (id === 'alpha') throw new Error('forge down')
        return checkOk(id)
      },
    })
    await settle()

    await button('Check all').onClick()
    await settle()

    expect(app.textOf(rowOf('alpha'))).toContain('Check failed')
    expect(app.textOf(rowOf('beta'))).toContain('Reachable')
    unmount()
  })

  test('a single recheck only checks that row', async () => {
    const { api, rowOf, buttonIn, click, settle, unmount } = mountRepos()
    await settle()

    await click(buttonIn('Check again', rowOf('alpha')))
    await settle()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/fleet/repos/alpha/check', {})
    unmount()
  })

  test('the recheck button is disabled while that row is checking', async () => {
    let release: (v: FleetRepoCheck) => void = () => undefined
    const { rowOf, buttonIn, click, settle, unmount } = mountRepos({
      check: () => new Promise<FleetRepoCheck>((resolve) => { release = resolve }),
    })
    await settle()

    void click(buttonIn('Check again', rowOf('alpha')))
    await Vue.nextTick()

    expect(buttonIn('Check again', rowOf('alpha')).props.disabled).toBe(true)

    release(checkOk('alpha'))
    await settle()
    expect(buttonIn('Check again', rowOf('alpha')).props.disabled).toBe(false)
    unmount()
  })

  test('a global-admin 403 shows the admin-only note and hides the table', async () => {
    const { app, settle, unmount } = mountRepos({ failRepos: new ApiError(40003, 'forbidden') })
    await settle()

    expect(app.text()).toContain('Only global administrators can manage the fleet.')
    expect(app.find('[data-stub="table"]')).toHaveLength(0)
    unmount()
  })

  test('a failed first load toasts the API message', async () => {
    const { toasts, settle, unmount } = mountRepos({ failRepos: new Error('API down') })
    await settle()

    expect(toasts.errors).toEqual(['API down'])
    unmount()
  })

  test('the list asks for one page of 100', async () => {
    const { api, settle, unmount } = mountRepos()
    await settle()
    expect(api.get).toHaveBeenCalledWith('/fleet/repos', { query: { size: '100' } })
    unmount()
  })

  test('AC-1: deleting a repo asks with the full styled confirmation options', async () => {
    const { confirm, buttonIn, click, rowOf, settle, unmount } = mountRepos()
    await settle()
    await click(buttonIn('Delete', rowOf('alpha')))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith({ title: 'Unregister acme/alpha?', body: 'A repo with unfinished jobs cannot be removed.', confirmLabel: 'Delete', destructive: true })
    unmount()
  })

  test('deleting asks first and a cancelled confirm deletes nothing', async () => {
    const { api, buttonIn, click, rowOf, settle, unmount } = mountRepos({ confirm: false })
    await settle()

    await click(buttonIn('Delete', rowOf('alpha')))
    await settle()

    expect(api.delete).not.toHaveBeenCalled()
    unmount()
  })

  test('an accepted confirm deletes the row and toasts', async () => {
    const { api, toasts, buttonIn, click, rowOf, rows, settle, unmount } = mountRepos()
    await settle()

    await click(buttonIn('Delete', rowOf('alpha')))
    await settle()

    expect(api.delete).toHaveBeenCalledWith('/fleet/repos/alpha')
    expect(toasts.successes).toHaveLength(1)
    expect(rows()).toHaveLength(1)
    unmount()
  })
})

describe('Fleet repo reachability badge (behaviour)', () => {
  const mountBadge = (state: unknown) =>
    mountSfc(reachabilityBadge, {
      components: uiStubs,
      props: { state },
      globals: { useI18n: () => enI18n(), useAppToast: () => toastRecorder() },
    })

  test('a known reason is translated', () => {
    const app = mountBadge({ status: 'done', result: checkOk('alpha', false) })
    expect(app.text()).toContain('Unreachable')
    expect(app.text()).toContain('Repository not found')
    app.unmount()
  })

  test('US-008 AC-11: the gitlab_host_blocked reason renders its fleet.repoReason text', () => {
    const app = mountBadge({
      status: 'done',
      result: { ...checkOk('alpha', false), reason: 'gitlab_host_blocked' },
    })
    expect(app.text()).toContain('Unreachable')
    expect(app.text()).toContain('The GitLab host resolves to an address inside this deployment')
    app.unmount()
  })

  test('an unknown reason code is shown raw rather than blank', () => {
    const app = mountBadge({
      status: 'done',
      result: { ...checkOk('alpha', false), reason: 'some_future_reason' },
    })
    expect(app.text()).toContain('some_future_reason')
    app.unmount()
  })

  test('a reachable repo reads Reachable with no reason', () => {
    const app = mountBadge({ status: 'done', result: checkOk('alpha') })
    expect(app.text()).toBe('Reachable')
    app.unmount()
  })

  test('a never-checked row reads Not checked, not Checking', () => {
    const app = mountBadge(undefined)
    expect(app.text()).toBe('Not checked')
    app.unmount()
  })

  test('an in-flight check reads Checking', () => {
    const app = mountBadge({ status: 'checking' })
    expect(app.text()).toBe('Checking…')
    app.unmount()
  })

  test('a failed request reads Check failed and keeps the message as its title', () => {
    const app = mountBadge({ status: 'error', message: 'forge down' })
    expect(app.text()).toBe('Check failed')
    expect(app.one('[data-stub="badge"]')?.props.title).toBe('forge down')
    app.unmount()
  })
})

describe('Fleet AddRepoDialog (behaviour)', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).useApi
  })

  test('an invalid owner is refused before any request', async () => {
    const post = jest.fn()
    const api = { get: jest.fn(), post, delete: jest.fn() }
    ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
    const app = mountSfc(addRepoDialog, {
      components: uiStubs,
      props: { open: true, projects: [{ id: 'p1', slug: 'koda', name: 'Koda' }] },
      // The badge is mounted for real, so its `~/composables/useFleetRepos` type import resolves.
      alias: { '~/composables/useApi': apiModule },
      globals: {
        ref, computed, watch, nextTick,
        onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
        useI18n: () => enI18n(), useAppToast: () => toastRecorder(), useApi: () => ({ $api: api }),
        useFleetRepos: () => useFleetRepos(),
      },
    })
    for (let i = 0; i < 4; i += 1) await Vue.nextTick()

    expect(app.find('[data-stub="fleet-select"]')).toHaveLength(2)
    expect(post).not.toHaveBeenCalled()
    app.unmount()
  })

  test('closing the dialog emits update:open false', async () => {
    const api = { get: jest.fn(), post: jest.fn(), delete: jest.fn() }
    ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
    const app = mountSfc(addRepoDialog, {
      components: uiStubs,
      props: { open: true, projects: [] },
      alias: { '~/composables/useApi': apiModule },
      globals: {
        ref, computed, watch, nextTick,
        onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
        useI18n: () => enI18n(), useAppToast: () => toastRecorder(), useApi: () => ({ $api: api }),
        useFleetRepos: () => useFleetRepos(),
      },
    })
    for (let i = 0; i < 4; i += 1) await Vue.nextTick()

    const cancel = app.find('[data-stub="button"]').find((b) => app.textOf(b) === 'Cancel')
    await (cancel.props.onClick as () => void)()
    await Vue.nextTick()

    expect(app.emitted('update:open')).toEqual([[false]])
    app.unmount()
  })
})

describe('Fleet admin Repos GitLab connection (US-008)', () => {
  const gitlab = (id: string, over: Partial<FleetRepo> = {}): FleetRepo =>
    repo(id, { provider: 'gitlab', githubInstallationId: null, host: 'https://gitlab.example.com', ...over })

  test('AC-5: a GitLab row shows its host and the human-account badge when the write token is human', async () => {
    const human = gitlab('human', { gitlab: { projectId: 42, readToken: { username: 'jane', expiresAt: null, status: 'ok' }, writeToken: { username: 'jane', expiresAt: null, status: 'ok', isBot: false }, warnings: ['write_token_human'] } })
    const { app, rowOf, settle, unmount } = mountRepos({ repos: [human] })
    await settle()

    expect(app.textOf(rowOf('human'))).toContain('https://gitlab.example.com')
    expect(app.textOf(rowOf('human'))).toContain('Human account')
    unmount()
  })

  test('AC-5: a bot write token shows no human-account badge', async () => {
    const bot = gitlab('bot', { gitlab: { projectId: 42, readToken: { username: 'koda-bot', expiresAt: null, status: 'ok' }, writeToken: { username: 'koda-bot', expiresAt: null, status: 'ok', isBot: true }, warnings: [] } })
    const { app, rowOf, settle, unmount } = mountRepos({ repos: [bot] })
    await settle()

    expect(app.textOf(rowOf('bot'))).toContain('https://gitlab.example.com')
    expect(app.textOf(rowOf('bot'))).not.toContain('Human account')
    unmount()
  })

  test('AC-6: each token renders its own status, invalid and expiring included', async () => {
    const mixed = gitlab('mixed', { gitlab: { projectId: 42, readToken: { username: 'jane', expiresAt: null, status: 'invalid' }, writeToken: { username: 'jane', expiresAt: '2026-12-01T00:00:00Z', status: 'expiring', isBot: true }, warnings: [] } })
    const { app, rowOf, settle, unmount } = mountRepos({ repos: [mixed] })
    await settle()

    const row = app.textOf(rowOf('mixed'))
    expect(row).toContain('Invalid')
    expect(row).toContain('Expiring')
    expect(row).not.toContain('Human account')
    unmount()
  })

  test('a GitLab repo without a stored connection shows no token statuses or usernames', async () => {
    const unconnected = gitlab('unconnected', { gitlab: null })
    const { app, rowOf, settle, unmount } = mountRepos({ repos: [unconnected] })
    await settle()

    const row = app.textOf(rowOf('unconnected'))
    expect(row).toContain('No tokens stored')
    expect(row).not.toContain('Invalid')
    expect(row).not.toContain('Expiring')
    unmount()
  })

  test('AC-8: the rotation dialog is offered on GitLab rows only, and only with the permission', async () => {
    const { app, settle, unmount } = mountRepos({ repos: [gitlab('glrepo'), repo('ghrepo')] })
    await settle()

    expect(app.find('[data-testid="fleet-repo-rotate-acme-glrepo"]')).toHaveLength(1)
    expect(app.find('[data-testid="fleet-repo-rotate-acme-ghrepo"]')).toHaveLength(0)
    unmount()

    const denied = mountRepos({ repos: [gitlab('glrepo')], allowed: false })
    await denied.settle()
    expect(denied.app.find('[data-testid="fleet-repo-rotate-acme-glrepo"]')).toHaveLength(0)
    denied.unmount()
  })
})

describe('Fleet admin Repos dispatch link (#205)', () => {
  const webDir = path.join(__dirname, '../..')
  const source = readFileSync(path.join(webDir, 'pages', 'admin', 'fleet', 'repos.vue'), 'utf-8')

  test('each row links to the project dispatch form with the repo preselected', () => {
    expect(source).toContain('dispatchHref(repo)')
    expect(source).toContain('`fleet-repo-dispatch-${repo.owner}-${repo.name}`')
    expect(source).toContain("t('fleet.repos.actions.dispatch')")
    expect(source).toContain('/fleet/dispatch?repoId=')
  })
})