/** The CI targets of one secret: the list, the add form, replacing and removing, and the reload while waiting. */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import { byId, check, click, secretUiStubs, select, settle, textOfId, type, valueOf } from '../helpers/secrets-harness'
import * as apiModule from '../../composables/useApi'

const PATH = '/projects/web/secrets/s1'
const PROOF = { password: 'pw' }

const secret = {
  id: 's1', scope: 'PROJECT', projectId: 'p1', repoId: null, name: 'NPM_TOKEN', level: 'STANDARD',
  deliveries: ['CI_SECRET'], version: 3, storeId: 'main', disabled: false, createdById: 'u1', updatedById: 'u1',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
}
const repos = [{ id: 'r1', label: 'acme/app', provider: 'github' }, { id: 'r2', label: 'acme/site', provider: 'gitlab' }]
const target = (overrides: Record<string, unknown> = {}) => ({
  id: 't1', repoId: 'r1', repo: 'acme/app', kind: 'GITHUB_REPO', environment: '', name: 'NPM_TOKEN', protected: false,
  replaceExisting: false, state: 'synced', version: 3, syncedAt: '2026-01-03T00:00:00Z', failure: null,
  failureTemporary: null, failedAt: null, changedOutside: null, createdAt: '2026-01-01T00:00:00Z', ...overrides,
})

const get = jest.fn<(path: string) => Promise<unknown>>()
const post = jest.fn<(path: string, body?: Record<string, unknown>) => Promise<unknown>>()
const remove = jest.fn<(path: string, options: unknown) => Promise<unknown>>()
let toast = toastRecorder()

const Proof = defineComponent({
  props: ['title', 'body', 'confirmLabel', 'saving', 'error'],
  emits: ['confirm', 'close', 'closeAutoFocus'],
  inheritAttrs: false,
  setup: (props, { emit }) => () => h('x-proof', {
    'data-title': props.title, 'data-body': props.body, 'data-error': props.error,
    onConfirm: (proof: unknown) => emit('confirm', proof), onClose: () => emit('close'),
  }),
})
const proof = (app: Mounted) => app.one('x-proof')
async function closeProof(app: Mounted): Promise<void> {
  (proof(app)?.props.onClose as () => void)()
  await settle()
}
async function prove(app: Mounted): Promise<void> {
  (proof(app)?.props.onConfirm as (value: unknown) => void)(PROOF)
  await settle()
}

async function mountDialog(props: Record<string, unknown> = {}): Promise<Mounted> {
  const app = mountSfc(webFile('components', 'secrets', 'SecretTargetsDialog.vue'), {
    props: { scope: { kind: 'project', slug: 'web' }, row: secret, repos, canUpdate: true, ...props },
    components: { ...secretUiStubs(), IdentityProofDialog: Proof },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      useApi: () => ({ $api: { get, post, delete: remove } }),
      useI18n: () => enI18n(),
      useAppToast: () => toast,
    },
  })
  await settle()
  return app
}

async function submitForm(app: Mounted): Promise<void> {
  (byId(app, 'ci-target-add-form')?.props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined })
  await settle()
}
const failure = (status: number, message: string, ret = status, errors?: Record<string, string[]>) =>
  new apiModule.ApiError(ret, message, errors, status)

beforeEach(() => {
  toast = toastRecorder()
  get.mockReset().mockResolvedValue([target()])
  post.mockReset().mockResolvedValue(target())
  remove.mockReset().mockResolvedValue(undefined)
})

describe('the list', () => {
  test('shows forge and repo, environment, name, state, version and when', async () => {
    get.mockResolvedValue([
      target(),
      target({ id: 't2', kind: 'GITHUB_ENVIRONMENT', environment: 'production', name: 'PROD_TOKEN', state: 'pending', version: null, syncedAt: null }),
      target({ id: 't3', kind: 'GITLAB_PROJECT', repo: 'acme/site', environment: '*', protected: true }),
    ])
    const app = await mountDialog()
    expect(get).toHaveBeenCalledWith(`${PATH}/targets`)
    const first = textOfId(app, 'ci-target-t1')
    for (const part of ['GitHub', 'acme/app', 'Repository secret', 'NPM_TOKEN', 'Synced', '3']) expect(first).toContain(part)
    const second = textOfId(app, 'ci-target-t2')
    for (const part of ['production', 'PROD_TOKEN', 'Pending', '—']) expect(second).toContain(part)
    const third = textOfId(app, 'ci-target-t3')
    for (const part of ['GitLab', 'acme/site', 'All environments', 'Protected branches only']) expect(third).toContain(part)
    expect(app.find('[data-stub="fleet-age"]').map(node => node.props.iso)).toContain('2026-01-03T00:00:00Z')
    app.unmount()
  })

  test.each([
    ['store_unavailable', 'GITHUB_REPO', 'The secret store could not be reached.'],
    ['provider_unreachable', 'GITLAB_PROJECT', 'GitLab could not be reached.'],
    ['provider_error', 'GITHUB_REPO', 'GitHub answered with an error.'],
    ['permission_missing', 'GITHUB_REPO', 'Secrets permission'],
    ['permission_missing', 'GITHUB_ENVIRONMENT', 'Environments permission'],
    ['permission_missing', 'GITLAB_PROJECT', 'GitLab sync token'],
    ['token_missing', 'GITLAB_PROJECT', 'GitLab sync token'],
    ['token_invalid', 'GITLAB_PROJECT', 'GitLab sync token'],
    ['token_invalid', 'GITHUB_REPO', 'GitHub App installation'],
    ['destination_missing', 'GITHUB_REPO', 'remove this target'],
    ['already_exists', 'GITHUB_REPO', 'koda did not write'],
    ['value_not_maskable', 'GITLAB_PROJECT', 'at least 8 characters'],
    ['value_too_long', 'GITLAB_PROJECT', 'too long for GitLab'],
    ['hiding_unsupported', 'GITLAB_PROJECT', 'GitLab 17.4 or later'],
    ['value_refused', 'GITLAB_PROJECT', 'limit of variables'],
    ['name_reserved', 'GITLAB_PROJECT', 'another name'],
    ['project_deleted', 'GITHUB_REPO', 'no longer updates this copy. Remove this target'],
    ['something_new', 'GITHUB_REPO', 'The copy could not be updated.'],
  ])('%s on %s says what to do', async (word, kind, sentence) => {
    get.mockResolvedValue([target({ kind, state: 'failed', failure: word, failureTemporary: false, failedAt: '2026-01-04T00:00:00Z' })])
    const app = await mountDialog()
    const text = textOfId(app, 'ci-target-failure-t1')
    expect(text).toContain(sentence)
    expect(text).not.toContain('secrets.ci')
    expect(text).not.toContain('keeps trying')
    app.unmount()
  })

  test('a temporary failure says koda keeps trying', async () => {
    get.mockResolvedValue([target({ state: 'failed', failure: 'provider_error', failureTemporary: true })])
    const app = await mountDialog()
    expect(textOfId(app, 'ci-target-failure-t1')).toContain('Koda keeps trying.')
    app.unmount()
  })

  test('a copy changed outside koda says how to restore it', async () => {
    get.mockResolvedValue([target({ changedOutside: true }), target({ id: 't2', changedOutside: false })])
    const app = await mountDialog()
    expect(textOfId(app, 'ci-target-changed-t1')).toBe('Changed outside koda. Sync now to restore it.')
    expect(byId(app, 'ci-target-changed-t2')).toBeUndefined()
    app.unmount()
  })

  test.each([
    ['value_not_maskable', 'Any value copied there earlier is still there.'],
    ['value_too_long', 'Any value copied there earlier is still there.'],
  ])('%s says GitLab may still hold an earlier value', async (word, sentence) => {
    get.mockResolvedValue([target({ kind: 'GITLAB_PROJECT', state: 'failed', failure: word, failureTemporary: false })])
    const app = await mountDialog()
    expect(textOfId(app, 'ci-target-failure-t1')).toContain(sentence)
    app.unmount()
  })

  test('a reader is told who must act instead of being told to', async () => {
    get.mockResolvedValue([
      target({ kind: 'GITLAB_PROJECT', state: 'failed', failure: 'token_missing', failureTemporary: false }),
      target({ id: 't2', changedOutside: true }),
    ])
    const app = await mountDialog({ canUpdate: false })
    for (const id of ['ci-target-failure-t1', 'ci-target-changed-t2']) {
      expect(textOfId(app, id)).toContain('Someone who can change this secret must')
      expect(textOfId(app, id)).not.toContain(', then Sync now')
    }
    app.unmount()
  })

  test('says so when there are none, and when the read fails', async () => {
    get.mockResolvedValueOnce([])
    const app = await mountDialog()
    expect(textOfId(app, 'ci-targets-empty')).toBe('No CI targets yet.')
    expect(byId(app, 'ci-target-sync')).toBeUndefined()
    app.unmount()
    get.mockRejectedValueOnce(failure(500, 'down'))
    const second = await mountDialog()
    expect(byId(second, 'ci-targets-failed')).toBeDefined()
    ;(byId(second, 'ci-targets-failed')?.props.onRetry as () => void)()
    await settle()
    expect(byId(second, 'ci-target-t1')).toBeDefined()
    second.unmount()
  })

  test('a person who may only read gets the list and nothing to press', async () => {
    get.mockResolvedValue([target({ state: 'failed', failure: 'already_exists' }), target({ id: 't2', state: 'removing' })])
    const app = await mountDialog({ canUpdate: false })
    for (const id of ['ci-target-add-form', 'ci-target-sync', 'ci-target-replace-t1', 'ci-target-remove-t1', 'ci-target-stop-t2']) {
      expect([id, byId(app, id)]).toEqual([id, undefined])
    }
    expect(byId(app, 'ci-target-t1')).toBeDefined()
    app.unmount()
  })
})

describe('replace it', () => {
  const refused = (overrides: Record<string, unknown> = {}) => target({ state: 'failed', failure: 'already_exists', failureTemporary: false, ...overrides })

  test('says the value is lost, asks for a proof and adds the target again with consent', async () => {
    get.mockResolvedValue([refused({ kind: 'GITHUB_ENVIRONMENT', environment: 'production' })])
    const app = await mountDialog()
    expect(textOfId(app, 'ci-target-t1')).toContain('cannot be recovered')
    await click(app, 'ci-target-replace-t1')
    expect(post).not.toHaveBeenCalled()
    expect(proof(app)?.props['data-body']).toContain('cannot be recovered')
    await prove(app)
    expect(post).toHaveBeenCalledWith(`${PATH}/targets`, {
      ...PROOF, repoId: 'r1', kind: 'GITHUB_ENVIRONMENT', environment: 'production', name: 'NPM_TOKEN', replaceExisting: true,
    })
    app.unmount()
  })

  test.each([
    ['GITHUB_REPO', '', {}],
    ['GITLAB_PROJECT', '*', { protected: true }],
  ])('%s sends only the fields its kind takes', async (kind, environment, extra) => {
    get.mockResolvedValue([refused({ kind, environment, protected: kind === 'GITLAB_PROJECT' })])
    const app = await mountDialog()
    await click(app, 'ci-target-replace-t1')
    await prove(app)
    expect(post).toHaveBeenCalledWith(`${PATH}/targets`, { ...PROOF, repoId: 'r1', kind, name: 'NPM_TOKEN', replaceExisting: true, ...extra })
    app.unmount()
  })

  test('once consent is given it says so and offers no button', async () => {
    get.mockResolvedValue([refused({ replaceExisting: true })])
    const app = await mountDialog()
    expect(textOfId(app, 'ci-target-replace-queued-t1')).toBe('Replacement queued')
    expect(byId(app, 'ci-target-replace-t1')).toBeUndefined()
    app.unmount()
  })
})

describe('the add form', () => {
  test('offers the repos, and the kinds of the chosen repo\'s forge', async () => {
    const app = await mountDialog()
    expect(app.find('[data-stub="select-item"]').map(node => app.textOf(node))).toEqual(['acme/app', 'acme/site'])
    await select(app, 'ci-target-repo', 'r1')
    expect(byId(app, 'ci-target-kind-GITHUB_ENVIRONMENT')).toBeDefined()
    expect(byId(app, 'ci-target-protected')).toBeUndefined()
    await select(app, 'ci-target-repo', 'r2')
    expect(byId(app, 'ci-target-kind-GITHUB_REPO')).toBeUndefined()
    expect(byId(app, 'ci-target-protected')?.props.checked).toBe(true)
    app.unmount()
  })

  test('always says who can read the copy, in words for the choice made', async () => {
    const app = await mountDialog()
    const warning = () => textOfId(app, 'ci-target-warning')
    expect(warning()).toContain('depends on where it goes')
    await select(app, 'ci-target-repo', 'r1')
    expect(warning()).toContain('Any workflow run from a branch of this repository can read it, including code an agent wrote.')
    expect(warning()).toContain('limited to protected branches is safer')
    await click(app, 'ci-target-kind-GITHUB_ENVIRONMENT')
    expect(warning()).toContain('Safe only if this environment is limited to protected branches in GitHub')
    expect(warning()).toContain('Koda does not set or check that.')
    await select(app, 'ci-target-repo', 'r2')
    expect(warning()).toBe('Only pipelines on protected branches and tags can read it.')
    await check(app, 'ci-target-protected', false)
    expect(warning()).toBe('Any pipeline can read it, including on branches with code an agent wrote.')
    app.unmount()
  })

  test('shows the secret\'s name as the placeholder and leaves an empty name out', async () => {
    const app = await mountDialog()
    expect(byId(app, 'ci-target-name')?.props.placeholder).toBe('NPM_TOKEN')
    await select(app, 'ci-target-repo', 'r1')
    await submitForm(app)
    expect(proof(app)?.props['data-body']).toBe('NPM_TOKEN will be copied to acme/app (repository secret).')
    const reads = get.mock.calls.length
    await prove(app)
    expect(post).toHaveBeenCalledWith(`${PATH}/targets`, { ...PROOF, repoId: 'r1', kind: 'GITHUB_REPO' })
    expect(toast.successes).toEqual(['Target added'])
    expect(get.mock.calls.length).toBe(reads + 1)
    expect(byId(app, 'ci-target-repo')?.props['model-value'] ?? byId(app, 'ci-target-repo')?.props.modelValue).toBe('')
    app.unmount()
  })

  test('sends the environment and the name, or the protection', async () => {
    const app = await mountDialog()
    await select(app, 'ci-target-repo', 'r1')
    await click(app, 'ci-target-kind-GITHUB_ENVIRONMENT')
    await type(app, 'ci-target-environment', 'production')
    await type(app, 'ci-target-name', 'PROD_TOKEN')
    await submitForm(app)
    await prove(app)
    expect(post).toHaveBeenLastCalledWith(`${PATH}/targets`, { ...PROOF, repoId: 'r1', kind: 'GITHUB_ENVIRONMENT', environment: 'production', name: 'PROD_TOKEN' })
    await select(app, 'ci-target-repo', 'r2')
    await submitForm(app)
    await prove(app)
    expect(post).toHaveBeenLastCalledWith(`${PATH}/targets`, { ...PROOF, repoId: 'r2', kind: 'GITLAB_PROJECT', protected: true })
    app.unmount()
  })

  test('needs a repo, and an environment for an environment secret', async () => {
    const app = await mountDialog()
    await submitForm(app)
    expect(textOfId(app, 'ci-target-error-repoId')).toBe('Choose a repository')
    await select(app, 'ci-target-repo', 'r1')
    await click(app, 'ci-target-kind-GITHUB_ENVIRONMENT')
    await submitForm(app)
    expect(textOfId(app, 'ci-target-error-environment')).toBe('Enter the environment name')
    expect(proof(app)).toBeUndefined()
    app.unmount()
  })

  test('says so when no repo can take the secret', async () => {
    const app = await mountDialog({ repos: [] })
    expect(textOfId(app, 'ci-target-no-repos')).toContain('There is no repository')
    expect(byId(app, 'ci-target-submit')).toBeUndefined()
    app.unmount()
  })

  test('a repo secret offers only its own repo', async () => {
    const app = await mountDialog({ row: { ...secret, scope: 'REPO', repoId: 'r2' } })
    expect(app.find('[data-stub="select-item"]').map(node => app.textOf(node))).toEqual(['acme/site'])
    app.unmount()
  })

  test.each([
    ['a taken destination', failure(409, 'Another CI target already writes to this destination'), 'ci-target-error-name'],
    ['a taken destination in Chinese', failure(409, '已有其他 CI 目标写入该位置'), 'ci-target-error-name'],
    ['a repo out of reach', failure(404, 'Fleet repository not found'), 'ci-target-error-repoId'],
    ['too many targets', failure(409, 'This secret already has the most CI targets it may have'), 'ci-target-form-error'],
    ['an earlier copy still being removed', failure(409, 'Koda is still removing an earlier copy with this name. Try again when that is done.'), 'ci-target-form-error'],
    ['a secret not deliverable', failure(409, 'Only a STANDARD secret with the CI secret delivery can have CI targets'), 'ci-target-form-error'],
    ['a secret that is gone', failure(404, 'Secret not found'), 'ci-target-form-error'],
    ['a field named by the message', failure(400, 'environment is not valid for a secret', -2), 'ci-target-error-environment'],
    ['a name that changes how CI jobs run', failure(400, 'This name can change how CI jobs run; give the target another name', -2), 'ci-target-error-name'],
    ['a field refused by the pipe', failure(422, 'bad', -2, { name: ['name must be a string'] }), 'ci-target-error-name'],
    ['anything else', failure(422, 'The GitLab token could not be used'), 'ci-target-form-error'],
  ])('%s is shown where it belongs and keeps what was typed', async (_name, err, id) => {
    post.mockRejectedValueOnce(err)
    const app = await mountDialog()
    await select(app, 'ci-target-repo', 'r1')
    await click(app, 'ci-target-kind-GITHUB_ENVIRONMENT')
    await type(app, 'ci-target-environment', 'production')
    await submitForm(app)
    await prove(app)
    expect(proof(app)).toBeUndefined()
    expect(textOfId(app, id)).toBe(err.firstError)
    expect(valueOf(app, 'ci-target-environment')).toBe('production')
    app.unmount()
  })

  test.each([
    [403, 'Wrong password', 'Wrong password'],
    [429, 'Too Many Requests', 'Too many attempts. Wait a moment, then try again.'],
  ])('a %i keeps the proof dialog open', async (status, message, shown) => {
    post.mockRejectedValueOnce(failure(status, message))
    const app = await mountDialog()
    await select(app, 'ci-target-repo', 'r1')
    await submitForm(app)
    await prove(app)
    expect(proof(app)?.props['data-error']).toBe(shown)
    app.unmount()
  })
})

describe('removing', () => {
  test.each([
    ['GITHUB_REPO', 'Also delete it from GitHub'],
    ['GITLAB_PROJECT', 'Also delete it from GitLab'],
  ])('%s asks with "%s" ticked', async (kind, label) => {
    get.mockResolvedValue([target({ kind })])
    const app = await mountDialog()
    await click(app, 'ci-target-remove-t1')
    expect(textOfId(app, 'ci-removal-dialog')).toContain(label)
    expect(byId(app, 'ci-removal-also')?.props.checked).toBe(true)
    await click(app, 'ci-removal-confirm')
    await prove(app)
    expect(remove).toHaveBeenCalledWith(`${PATH}/targets/t1`, { body: { ...PROOF, keepForgeCopy: false } })
    expect(toast.successes).toEqual(['Target removed'])
    app.unmount()
  })

  test('unticked keeps the copy', async () => {
    const app = await mountDialog()
    await click(app, 'ci-target-remove-t1')
    await check(app, 'ci-removal-also', false)
    await click(app, 'ci-removal-confirm')
    await prove(app)
    expect(remove).toHaveBeenCalledWith(`${PATH}/targets/t1`, { body: { ...PROOF, keepForgeCopy: true } })
    app.unmount()
  })

  test('cancelling asks for nothing', async () => {
    const app = await mountDialog()
    await click(app, 'ci-target-remove-t1')
    await click(app, 'ci-removal-cancel')
    expect(byId(app, 'ci-removal-dialog')).toBeUndefined()
    expect(proof(app)).toBeUndefined()
    app.unmount()
  })

  test('a target already being removed can be forgotten, leaving the copy', async () => {
    get.mockResolvedValue([target({ state: 'removing' })])
    const app = await mountDialog()
    expect(byId(app, 'ci-target-remove-t1')).toBeUndefined()
    await click(app, 'ci-target-stop-t1')
    expect(proof(app)?.props['data-body']).toContain('stays on acme/app (repository secret)')
    await prove(app)
    expect(remove).toHaveBeenCalledWith(`${PATH}/targets/t1`, { body: { ...PROOF, keepForgeCopy: true } })
    app.unmount()
  })

  test('a refused removal shows the message and reads the list again', async () => {
    remove.mockRejectedValueOnce(failure(404, 'CI target not found'))
    const app = await mountDialog()
    await click(app, 'ci-target-remove-t1')
    await click(app, 'ci-removal-confirm')
    const reads = get.mock.calls.length
    await prove(app)
    expect(toast.errors).toEqual(['CI target not found'])
    expect(get.mock.calls.length).toBe(reads + 1)
    app.unmount()
  })
})

describe('sync now', () => {
  test('needs no proof and reads the list again', async () => {
    const app = await mountDialog()
    const reads = get.mock.calls.length
    await click(app, 'ci-target-sync')
    expect(post).toHaveBeenCalledWith(`${PATH}/sync`)
    expect(proof(app)).toBeUndefined()
    expect(toast.successes).toEqual(['Sync requested'])
    expect(get.mock.calls.length).toBe(reads + 1)
    app.unmount()
  })

  test('a 429 says to wait half a minute', async () => {
    post.mockRejectedValueOnce(failure(429, 'A sync of this secret was just requested'))
    const app = await mountDialog()
    await click(app, 'ci-target-sync')
    expect(toast.errors).toEqual(['A sync was just requested. Wait half a minute, then try again.'])
    app.unmount()
  })
})

describe('which copy is meant', () => {
  const two = [
    target({ state: 'failed', failure: 'already_exists' }),
    target({ id: 't2', kind: 'GITHUB_ENVIRONMENT', environment: 'production', state: 'failed', failure: 'already_exists' }),
  ]

  test('two cards of one repo and name have different button names', async () => {
    get.mockResolvedValue([...two, target({ id: 't3', state: 'removing' }), target({ id: 't4', kind: 'GITHUB_ENVIRONMENT', environment: 'staging', state: 'removing' })])
    const app = await mountDialog()
    const label = (id: string) => byId(app, id)?.props['aria-label']
    expect(label('ci-target-remove-t1')).toBe('Remove NPM_TOKEN from acme/app (repository secret)')
    expect(label('ci-target-remove-t2')).toBe('Remove NPM_TOKEN from acme/app (production)')
    expect(label('ci-target-replace-t1')).not.toBe(label('ci-target-replace-t2'))
    expect(label('ci-target-stop-t3')).not.toBe(label('ci-target-stop-t4'))
    app.unmount()
  })

  test.each([
    ['GITHUB_ENVIRONMENT', 'production', false, 'acme/app (production)'],
    ['GITLAB_PROJECT', '*', true, 'acme/app (protected branches only)'],
    ['GITLAB_PROJECT', '*', false, 'acme/app (all environments)'],
  ])('%s %s (protected %s): the confirmation and the proofs say %s', async (kind, environment, isProtected, where) => {
    get.mockResolvedValue([target({ kind, environment, protected: isProtected, state: 'failed', failure: 'provider_error' }),
      target({ id: 't2', kind, environment, protected: isProtected, state: 'failed', failure: 'already_exists' })])
    const app = await mountDialog()
    await click(app, 'ci-target-remove-t1')
    expect(textOfId(app, 'ci-removal-dialog')).toContain(where)
    await click(app, 'ci-removal-confirm')
    expect(proof(app)?.props['data-body']).toContain(where)
    await closeProof(app)
    await click(app, 'ci-target-replace-t2')
    expect(proof(app)?.props['data-body']).toContain(where)
    app.unmount()
  })
})

describe('a copy koda never wrote', () => {
  test('is removed without asking about the forge, and the API decides what stays', async () => {
    get.mockResolvedValue([target({ state: 'failed', failure: 'already_exists' })])
    const app = await mountDialog()
    await click(app, 'ci-target-remove-t1')
    expect(byId(app, 'ci-removal-also')).toBeUndefined()
    expect(textOfId(app, 'ci-removal-dialog')).toContain('Koda leaves a value it did not write alone on GitHub')
    await click(app, 'ci-removal-confirm')
    await prove(app)
    expect(remove).toHaveBeenCalledWith(`${PATH}/targets/t1`, { body: { ...PROOF, keepForgeCopy: false } })
    app.unmount()
  })

  test('a queued replacement is left to the API too, which may have written it meanwhile', async () => {
    get.mockResolvedValue([target({ state: 'failed', failure: 'already_exists', replaceExisting: true })])
    const app = await mountDialog()
    await click(app, 'ci-target-remove-t1')
    expect(byId(app, 'ci-removal-also')).toBeUndefined()
    expect(textOfId(app, 'ci-removal-dialog')).toContain('Koda leaves a value it did not write alone on GitHub')
    await click(app, 'ci-removal-confirm')
    await prove(app)
    expect(remove).toHaveBeenCalledWith(`${PATH}/targets/t1`, { body: { ...PROOF, keepForgeCopy: false } })
    app.unmount()
  })
})

describe('what the dialog offers', () => {
  test.each([
    ['denied', 'You do not have permission to list repositories'],
    ['failed', 'The repositories could not be loaded.'],
  ])('a repo list that is %s says so', async (reposProblem, text) => {
    const app = await mountDialog({ repos: [], reposProblem })
    expect(textOfId(app, 'ci-target-no-repos')).toContain(text)
    expect(textOfId(app, 'ci-target-no-repos')).not.toContain('There is no repository')
    app.unmount()
  })

  test('a secret without the CI delivery has no add form, and keeps sync for what is left', async () => {
    get.mockResolvedValue([target({ state: 'removing' })])
    const app = await mountDialog({ row: { ...secret, deliveries: [] } })
    expect(byId(app, 'ci-target-add-form')).toBeUndefined()
    expect(byId(app, 'ci-target-sync')).toBeDefined()
    app.unmount()
  })

  test('the sync button stays focusable while it runs, and takes one press', async () => {
    let answer: (value: unknown) => void = () => undefined
    post.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const app = await mountDialog()
    await click(app, 'ci-target-sync')
    expect(byId(app, 'ci-target-sync')?.props.disabled).toBeUndefined()
    expect(byId(app, 'ci-target-sync')?.props['aria-disabled']).toBe(true)
    await click(app, 'ci-target-sync')
    expect(post).toHaveBeenCalledTimes(1)
    answer({})
    await settle()
    expect(byId(app, 'ci-target-sync')?.props['aria-disabled']).toBeUndefined()
    app.unmount()
  })
})

describe('after Sync now', () => {
  const tick = async (ms: number): Promise<void> => { await jest.advanceTimersByTimeAsync(ms) }
  const failedRow = (failedAt: string, overrides: Record<string, unknown> = {}) =>
    target({ state: 'failed', failure: 'provider_error', failureTemporary: true, failedAt, ...overrides })
  const OLD = '2026-01-04T00:00:00Z'
  const NEW = '2026-01-04T00:00:09Z'

  async function syncedDialog(props: Record<string, unknown> = {}): Promise<Mounted> {
    const app = mountSfc(webFile('components', 'secrets', 'SecretTargetsDialog.vue'), {
      props: { scope: { kind: 'project', slug: 'web' }, row: secret, repos, canUpdate: true, ...props },
      components: { ...secretUiStubs(), IdentityProofDialog: Proof },
      alias: { '~/composables/useApi': apiModule },
      globals: { useApi: () => ({ $api: { get, post, delete: remove } }), useI18n: () => enI18n(), useAppToast: () => toast },
    })
    await tick(0)
    return app
  }
  const pressSync = async (app: Mounted): Promise<void> => {
    (byId(app, 'ci-target-sync')?.props.onClick as () => void)()
    await tick(0)
  }

  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  test.each([
    ['a newer failure', failedRow(NEW)],
    ['another state', target()],
  ])('reads until a failed row has %s, saying it is trying again', async (_name, after) => {
    get.mockResolvedValue([failedRow(OLD)])
    const app = await syncedDialog()
    expect(byId(app, 'ci-target-retrying-t1')).toBeUndefined()
    await pressSync(app)
    expect(textOfId(app, 'ci-target-retrying-t1')).toBe('Trying again')
    expect(byId(app, 'ci-target-failure-t1')).toBeDefined()
    await tick(5_000)
    expect(get).toHaveBeenCalledTimes(3)
    get.mockResolvedValue([after])
    await tick(5_000)
    expect(byId(app, 'ci-target-retrying-t1')).toBeUndefined()
    await tick(30_000)
    expect(get).toHaveBeenCalledTimes(4)
    app.unmount()
  })

  test('gives up after 2 minutes and stops saying it is trying', async () => {
    get.mockResolvedValue([failedRow(OLD)])
    const app = await syncedDialog()
    await pressSync(app)
    await tick(600_000)
    expect(get).toHaveBeenCalledTimes(26)
    expect(byId(app, 'ci-target-retrying-t1')).toBeUndefined()
    app.unmount()
  })

  test.each([
    ['just now', 0, true],
    ['over 2 minutes ago', 121_000, false],
  ])('a sync asked from the row menu %s is followed: %s', async (_name, age, followed) => {
    get.mockResolvedValue([failedRow(OLD)])
    const app = await syncedDialog({ synced: { at: Date.now() - age, rows: { t1: { state: 'failed', failedAt: OLD } } } })
    expect(byId(app, 'ci-target-retrying-t1') !== undefined).toBe(followed)
    await tick(5_000)
    expect(get).toHaveBeenCalledTimes(followed ? 2 : 1)
    app.unmount()
  })
})

describe('while a copy is waiting', () => {
  const tick = async (ms: number): Promise<void> => { await jest.advanceTimersByTimeAsync(ms) }

  test('reads every 5 seconds, announces the change, stops when settled and on close', async () => {
    jest.useFakeTimers()
    try {
      get.mockResolvedValueOnce([target({ state: 'pending' })]).mockResolvedValue([target()])
      const app = mountSfc(webFile('components', 'secrets', 'SecretTargetsDialog.vue'), {
        props: { scope: { kind: 'project', slug: 'web' }, row: secret, repos, canUpdate: true },
        components: { ...secretUiStubs(), IdentityProofDialog: Proof },
        alias: { '~/composables/useApi': apiModule },
        globals: { useApi: () => ({ $api: { get, post, delete: remove } }), useI18n: () => enI18n(), useAppToast: () => toast },
      })
      await tick(0)
      expect(byId(app, 'ci-targets-announce')?.props['aria-live']).toBe('polite')
      expect(textOfId(app, 'ci-targets-announce')).toBe('')
      await tick(5_000)
      expect(get).toHaveBeenCalledTimes(2)
      expect(textOfId(app, 'ci-targets-announce')).toBe('NPM_TOKEN on acme/app (repository secret): Synced')
      await tick(30_000)
      expect(get).toHaveBeenCalledTimes(2)
      get.mockResolvedValue([target({ state: 'removing' })])
      ;(byId(app, 'ci-target-sync')?.props.onClick as () => void)()
      await tick(0)
      expect(get).toHaveBeenCalledTimes(3)
      await tick(5_000)
      expect(get).toHaveBeenCalledTimes(4)
      app.unmount()
      await tick(60_000)
      expect(get).toHaveBeenCalledTimes(4)
    } finally {
      jest.useRealTimers()
    }
  })
})
