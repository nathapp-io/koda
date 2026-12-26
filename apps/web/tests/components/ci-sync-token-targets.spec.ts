/** The ways into a repo's CI sync token from a secret's CI targets: a failed copy and the add form. */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { byId, click, secretUiStubs, select, settle, textOfId, type, valueOf } from '../helpers/secrets-harness'
import * as apiModule from '../../composables/useApi'

const TARGETS = '/projects/web/secrets/s1/targets'
const TOKEN_PATH = '/projects/web/fleet/repos/r2/ci-token'
const READ = 'project.secret.read'
const UPDATE = 'project.secret.update'

const secret = {
  id: 's1', scope: 'PROJECT', projectId: 'p1', repoId: null, name: 'NPM_TOKEN', level: 'STANDARD',
  deliveries: ['CI_SECRET'], version: 3, storeId: 'main', disabled: false, createdById: 'u1', updatedById: 'u1',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
}
const repos = [{ id: 'r1', label: 'acme/app', provider: 'github' }, { id: 'r2', label: 'acme/site', provider: 'gitlab', projectSlug: 'web' }]
const target = (overrides: Record<string, unknown> = {}) => ({
  id: 't1', repoId: 'r2', repo: 'acme/site', kind: 'GITLAB_PROJECT', environment: '*', name: 'NPM_TOKEN', protected: true,
  replaceExisting: false, state: 'failed', version: 3, syncedAt: null, failure: 'token_missing',
  failureTemporary: false, failedAt: '2026-01-04T00:00:00Z', changedOutside: null, createdAt: '2026-01-01T00:00:00Z', ...overrides,
})

let targets: unknown[] = []
let status: unknown
const get = jest.fn<(path: string) => Promise<unknown>>()
const put = jest.fn<(path: string, body: unknown) => Promise<unknown>>()
const remove = jest.fn<(path: string, options: unknown) => Promise<unknown>>()
let held: readonly string[] = []
const permissionReads = () => get.mock.calls.filter(([path]) => path === '/me/permissions')

const Proof = defineComponent({
  props: ['title', 'body', 'confirmLabel', 'saving', 'error'],
  emits: ['confirm', 'close', 'closeAutoFocus'],
  inheritAttrs: false,
  setup: (_props, { emit }) => () => h('x-proof', { onConfirm: (proof: unknown) => emit('confirm', proof) }),
})

async function mountDialog(keys: readonly string[] = [READ, UPDATE], props: Record<string, unknown> = {}): Promise<Mounted> {
  held = keys
  const app = mountSfc(webFile('components', 'secrets', 'SecretTargetsDialog.vue'), {
    props: { scope: { kind: 'project', slug: 'web' }, row: secret, repos, canUpdate: true, ...props },
    components: { ...secretUiStubs(), IdentityProofDialog: Proof },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      useApi: () => ({ $api: { get, put, post: jest.fn(), delete: remove } }),
      useConfirm: () => ({ confirm: async () => true }),
      useI18n: () => enI18n(),
      useAppToast: () => toastRecorder(),
      useProjectPermissionsFor: () => projectPermissionsStub([]),
    },
  })
  await settle()
  return app
}

async function saveToken(app: Mounted): Promise<void> {
  await type(app, 'ci-sync-token-value', 'sync-token-new')
  ;(byId(app, 'ci-sync-token-form')?.props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined })
  await settle()
  ;(app.one('x-proof')?.props.onConfirm as (value: unknown) => void)({ password: 'pw' })
  await settle()
}

const reads = (path: string) => get.mock.calls.filter(([called]) => called === path).length

beforeEach(() => {
  targets = [target()]
  status = { configured: false, username: null, expiresAt: null, invalid: false, savedAt: null }
  get.mockReset().mockImplementation(async (path) => {
    if (path === '/me/permissions') return { keys: held }
    return path.endsWith('/targets') ? targets : status
  })
  remove.mockReset().mockImplementation(async () => {
    status = { configured: false, username: null, expiresAt: null, invalid: false, savedAt: null }
    return { deleted: true }
  })
  put.mockReset().mockImplementation(async () => {
    status = { configured: true, username: 'koda-bot', expiresAt: null, invalid: false, savedAt: '2026-01-05T00:00:00Z' }
    return status
  })
})

describe('from a failed copy', () => {
  test.each(['token_missing', 'token_invalid', 'permission_missing'])('%s on GitLab offers the token', async (failure) => {
    targets = [target({ failure })]
    const app = await mountDialog()
    expect(textOfId(app, 'ci-sync-token-open-t1')).toBe('Set the CI sync token')
    expect(byId(app, 'ci-sync-token-panel')).toBeUndefined()
    await click(app, 'ci-sync-token-open-t1')
    expect(textOfId(app, 'ci-sync-token-panel')).toContain('acme/site')
    // The button's words, then the panel.
    expect(reads(TOKEN_PATH)).toBe(2)
    await click(app, 'ci-sync-token-hide')
    expect(byId(app, 'ci-sync-token-panel')).toBeUndefined()
    app.unmount()
  })

  test.each([
    ['a copy that fails otherwise', { failure: 'value_too_long' }],
    ['a copy that works', { failure: null, state: 'synced' }],
    ['a copy being removed', { failure: null, state: 'removing' }],
  ])('%s still offers it', async (_name, overrides) => {
    targets = [target(overrides)]
    const app = await mountDialog()
    expect(byId(app, 'ci-sync-token-open-t1')).toBeDefined()
    app.unmount()
  })

  test.each([
    ['no token', { configured: false, invalid: false }, 'Set the CI sync token'],
    ['a saved token', { configured: true, invalid: false }, 'CI sync token'],
    ['a refused token', { configured: true, invalid: true }, 'CI sync token'],
  ])('with %s only the words differ', async (_name, state, words) => {
    status = state
    const app = await mountDialog()
    expect(textOfId(app, 'ci-sync-token-open-t1')).toBe(words)
    app.unmount()
  })

  test('the words follow a save', async () => {
    const app = await mountDialog()
    await click(app, 'ci-sync-token-open-t1')
    await saveToken(app)
    expect(textOfId(app, 'ci-sync-token-open-t1')).toBe('CI sync token')
    app.unmount()
  })

  test('a GitHub copy offers nothing', async () => {
    targets = [target({ kind: 'GITHUB_REPO', repoId: 'r1', failure: 'permission_missing' })]
    const app = await mountDialog()
    expect(byId(app, 'ci-sync-token-open-t1')).toBeUndefined()
    app.unmount()
  })

  test('nobody without the update permission is offered it', async () => {
    const app = await mountDialog([READ])
    expect(byId(app, 'ci-sync-token-open-t1')).toBeUndefined()
    app.unmount()
  })

  test('the update permission alone is enough, and the state is not asked for', async () => {
    const app = await mountDialog([UPDATE])
    expect(textOfId(app, 'ci-sync-token-open-t1')).toBe('CI sync token')
    expect(reads(TOKEN_PATH)).toBe(0)
    app.unmount()
  })

  test('after a save the list is read again and says the copy is being tried', async () => {
    const app = await mountDialog()
    await click(app, 'ci-sync-token-open-t1')
    const before = reads(TARGETS)
    await saveToken(app)
    expect(put).toHaveBeenCalledWith(TOKEN_PATH, { password: 'pw', token: 'sync-token-new' })
    expect(reads(TARGETS)).toBe(before + 1)
    expect(textOfId(app, 'ci-target-retrying-t1')).toBe('Trying again')
    app.unmount()
  })

  test('a global secret uses the project of the repo', async () => {
    const app = await mountDialog([READ, UPDATE], {
      scope: { kind: 'global' }, repos: [{ id: 'r2', label: 'acme/site', provider: 'gitlab', projectSlug: 'other' }],
    })
    expect(permissionReads()).toEqual([['/me/permissions', { query: { project: 'other' } }]])
    app.unmount()
  })

  test('a global secret with no known project for the repo offers nothing', async () => {
    const app = await mountDialog([READ, UPDATE], { scope: { kind: 'global' }, repos: [] })
    expect(byId(app, 'ci-sync-token-open-t1')).toBeUndefined()
    app.unmount()
  })
})

describe('from the add form', () => {
  beforeEach(() => { targets = [] })

  test('choosing a GitLab repo offers it, before and after one is saved', async () => {
    const app = await mountDialog()
    expect(byId(app, 'ci-sync-token-open-add')).toBeUndefined()
    await select(app, 'ci-target-repo', 'r2')
    expect(textOfId(app, 'ci-sync-token-open-add')).toBe('Set the CI sync token')
    await click(app, 'ci-sync-token-open-add')
    await saveToken(app)
    expect(textOfId(app, 'ci-sync-token-open-add')).toBe('CI sync token')
    app.unmount()
  })

  test.each([
    ['a saved token', { configured: true, invalid: false }],
    ['a refused token', { configured: true, invalid: true }],
    ['an expired token', { configured: true, invalid: false, expiresAt: '2020-01-01T00:00:00Z' }],
  ])('with %s it is offered too', async (_name, state) => {
    status = state
    const app = await mountDialog()
    await select(app, 'ci-target-repo', 'r2')
    expect(textOfId(app, 'ci-sync-token-open-add')).toBe('CI sync token')
    app.unmount()
  })

  test('without update nothing is asked and nothing offered', async () => {
    const app = await mountDialog([READ])
    await select(app, 'ci-target-repo', 'r2')
    expect(byId(app, 'ci-sync-token-open-add')).toBeUndefined()
    expect(reads(TOKEN_PATH)).toBe(0)
    app.unmount()
  })

  test('without read it is offered, and nothing is asked', async () => {
    const app = await mountDialog([UPDATE])
    await select(app, 'ci-target-repo', 'r2')
    expect(textOfId(app, 'ci-sync-token-open-add')).toBe('CI sync token')
    expect(reads(TOKEN_PATH)).toBe(0)
    app.unmount()
  })

  test('a GitHub repo offers nothing', async () => {
    const app = await mountDialog()
    await select(app, 'ci-target-repo', 'r1')
    expect(byId(app, 'ci-sync-token-open-add')).toBeUndefined()
    app.unmount()
  })
})

describe('two GitLab repos', () => {
  const OTHER_PATH = '/projects/web/fleet/repos/r3/ci-token'
  const both = [...repos, { id: 'r3', label: 'acme/docs', provider: 'gitlab', projectSlug: 'web' }]

  beforeEach(() => {
    targets = [target(), target({ id: 't2', repoId: 'r3', repo: 'acme/docs' })]
    get.mockImplementation(async (path) => {
      if (path === '/me/permissions') return { keys: held }
      if (path.endsWith('/targets')) return targets
      return path === OTHER_PATH ? { ...(status as object), configured: true, username: 'docs-bot' } : status
    })
  })

  test('a token typed for one repo does not follow to the other', async () => {
    const app = await mountDialog([READ, UPDATE], { repos: both })
    await click(app, 'ci-sync-token-open-t1')
    await type(app, 'ci-sync-token-value', 'sync-token-for-site')

    await click(app, 'ci-sync-token-open-t2')

    expect(valueOf(app, 'ci-sync-token-value')).toBe('')
    expect(textOfId(app, 'ci-sync-token-state')).toContain('docs-bot')
    await saveToken(app)
    expect(put.mock.calls).toEqual([[OTHER_PATH, { password: 'pw', token: 'sync-token-new' }]])
    app.unmount()
  })

  test('only the rows of the repo whose token was saved are marked as tried again', async () => {
    const app = await mountDialog([READ, UPDATE], { repos: both })
    await click(app, 'ci-sync-token-open-t1')
    await saveToken(app)
    expect(textOfId(app, 'ci-target-retrying-t1')).toBe('Trying again')
    expect(byId(app, 'ci-target-retrying-t2')).toBeUndefined()
    app.unmount()
  })
})

describe('the panel', () => {
  test('the permissions of a project are read once for all its rows and the panel', async () => {
    targets = [target(), target({ id: 't2' }), target({ id: 't3' })]
    const app = await mountDialog()
    await click(app, 'ci-sync-token-open-t2')
    expect(permissionReads()).toHaveLength(1)
    app.unmount()
  })

  test('is a group named by its title', async () => {
    const app = await mountDialog()
    await click(app, 'ci-sync-token-open-t1')
    const panel = byId(app, 'ci-sync-token-panel')
    expect(panel?.props.role).toBe('group')
    expect(app.one(`[id="${String(panel?.props['aria-labelledby'])}"]`)).toBeDefined()
    app.unmount()
  })

  test('the list is read again after a remove', async () => {
    status = { configured: true, username: 'koda-bot', expiresAt: null, invalid: false, savedAt: '2026-01-05T00:00:00Z' }
    const app = await mountDialog()
    await click(app, 'ci-sync-token-open-t1')
    const before = reads(TARGETS)
    await click(app, 'ci-sync-token-remove')
    ;(app.one('x-proof')?.props.onConfirm as (value: unknown) => void)({ password: 'pw' })
    await settle()
    expect(remove).toHaveBeenCalledWith(TOKEN_PATH, { body: { password: 'pw' } })
    expect(reads(TARGETS)).toBe(before + 1)
    app.unmount()
  })

  describe('focus', () => {
    const focused: string[] = []
    let missing: string[] = []
    beforeEach(() => {
      focused.length = 0
      missing = []
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: { getElementById: (id: string) => (missing.includes(id) ? null : { focus: () => focused.push(id) }) },
      })
    })
    afterEach(() => { Reflect.deleteProperty(globalThis, 'document') })

    test('goes to the panel, and back to the button on Hide', async () => {
      const app = await mountDialog()
      await click(app, 'ci-sync-token-open-t1')
      expect(focused).toEqual(['ci-sync-token-panel'])
      await click(app, 'ci-sync-token-hide')
      expect(focused).toEqual(['ci-sync-token-panel', 'ci-sync-token-open-t1'])
      app.unmount()
    })

    test('goes to the list on Hide when the button has gone', async () => {
      const app = await mountDialog()
      await click(app, 'ci-sync-token-open-t1')
      missing = ['ci-sync-token-open-t1']
      await click(app, 'ci-sync-token-hide')
      expect(focused.at(-1)).toBe('ci-targets-list')
      app.unmount()
    })
  })
})
