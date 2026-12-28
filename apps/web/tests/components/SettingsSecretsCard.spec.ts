/** The secrets card: the list, who may do what, and every write behind a proof of identity. */
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h, onBeforeUnmount } from 'vue'
import { readFileSync } from 'node:fs'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, i18nStub, toastRecorder } from '../helpers/fleet-harness'
import { globalPermissionsStub, projectPermissionsStub } from '../helpers/permission-nav'
import { byId, check, click, closeMenu, moveTo, pick, secretMenuAlias, secretUiStubs, select, settle, submit, type, valueOf, textOfId } from '../helpers/secrets-harness'
import * as apiModule from '../../composables/useApi'

const SENTINEL = 'sentinel-secret-value'
const PATH = '/projects/web/secrets'
const PROOF = { password: 'pw' }

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 's1', scope: 'PROJECT', projectId: 'p1', repoId: null, name: 'NPM_TOKEN', level: 'LOW', deliveries: [],
  version: 2, storeId: 'main', disabled: false, createdById: 'u1', updatedById: 'u1',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', ...overrides,
})
const rows = [
  row(),
  row({ id: 's2', scope: 'REPO', repoId: 'r1', name: 'DEPLOY_KEY', level: 'STANDARD', disabled: true }),
  row({ id: 's3', scope: 'REPO', repoId: 'gone', name: 'OLD_KEY', deliveries: ['JOB_VARIABLE'] }),
]
const page = (records: unknown[] = rows, extra: Record<string, unknown> = {}) => ({ records, current: 1, total: records.length, hasNext: false, hasPrev: false, ...extra })

const get = jest.fn<(path: string, options?: { query?: Record<string, string> }) => Promise<unknown>>()
const post = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
const patch = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
const remove = jest.fn<(path: string, options: unknown) => Promise<unknown>>()
const confirm = jest.fn<(options: unknown) => Promise<boolean>>()
let toast = toastRecorder()

/** The `closeAutoFocus` of each proof dialog that has closed, as the dialog primitive sends it. */
let closings: Array<{ defaultPrevented: boolean; preventDefault: () => void }> = []

/** Stands in for the proof dialog, which has its own spec. */
const Proof = defineComponent({
  props: ['title', 'body', 'confirmLabel', 'saving', 'error'],
  emits: ['confirm', 'close', 'closeAutoFocus'],
  inheritAttrs: false,
  setup: (props, { emit }) => {
    onBeforeUnmount(() => {
      const event = { defaultPrevented: false, preventDefault: () => { event.defaultPrevented = true } }
      closings.push(event)
      emit('closeAutoFocus', event)
    })
    return () => h('x-proof', {
      'data-title': props.title, 'data-body': props.body, 'data-error': props.error,
      onConfirm: (proof: unknown) => emit('confirm', proof), onClose: () => emit('close'),
    })
  },
})
const proof = (app: Mounted) => app.one('x-proof')
async function prove(app: Mounted): Promise<void> {
  (proof(app)?.props.onConfirm as (value: unknown) => void)(PROOF)
  await settle()
}
async function closeProof(app: Mounted): Promise<void> {
  (proof(app)?.props.onClose as () => void)()
  await settle()
}

const ALL = ['project.secret.read', 'project.secret.create', 'project.secret.update', 'project.secret.delete']
const repos = [{ id: 'r1', label: 'acme/app' }]

async function mountCard(keys: readonly string[] = ALL, props: Record<string, unknown> = {}): Promise<Mounted> {
  const app = mountSfc(webFile('components', 'SettingsSecretsCard.vue'), {
    props: { scope: { kind: 'project', slug: 'web' }, repos, ...props },
    components: { ...secretUiStubs(), IdentityProofDialog: Proof },
    alias: { '~/composables/useApi': apiModule, ...secretMenuAlias() },
    globals: {
      useApi: () => ({ $api: { get, post, patch, delete: remove } }),
      useI18n: () => i18nStub(),
      useAppToast: () => toast,
      useConfirm: () => ({ confirm }),
      useProjectPermissions: () => projectPermissionsStub(keys),
      useGlobalPermissions: () => globalPermissionsStub(keys),
    },
  })
  await settle()
  return app
}

async function addSecret(app: Mounted): Promise<void> {
  await click(app, 'secrets-add')
  await type(app, 'secret-form-name', 'NEW_TOKEN')
  await type(app, 'secret-form-value', SENTINEL)
  await submit(app)
}

async function rotateSecret(app: Mounted): Promise<void> {
  await pick(app, 'secret-rotate-s1')
  await type(app, 'secret-form-value', SENTINEL)
  await submit(app)
}

const unanswered = () => Object.assign(new Error('[PATCH] "https://koda.invalid/api/x": <no response> Failed to fetch'), { name: 'FetchError' })

const failure = (status: number, message: string, ret = status, errors?: Record<string, string[]>) =>
  new apiModule.ApiError(ret, message, errors, status)

const listReads = () => get.mock.calls.length

beforeEach(() => {
  closings = []
  toast = toastRecorder()
  get.mockReset().mockResolvedValue(page())
  post.mockReset().mockResolvedValue(row({ id: 's9' }))
  patch.mockReset().mockResolvedValue(row())
  remove.mockReset().mockResolvedValue(undefined)
  confirm.mockReset().mockResolvedValue(true)
})

/**
 * The first mount of the real card compiles it and every module it imports, which is slow on a loaded
 * machine (this suite runs beside the other packages' suites). The warm-up pays that cost in a hook with
 * its own budget, so no test's own five seconds carries it.
 */
beforeAll(async () => {
  get.mockResolvedValue(page([]))
  const warm = await mountCard()
  warm.unmount()
}, 60_000)

describe('the list', () => {
  test('shows name, level, delivery, scope, version, age and state', async () => {
    const app = await mountCard()
    expect(get).toHaveBeenCalledWith(PATH, { query: { size: '100' } })
    const first = textOfId(app, 'secret-row-s1')
    for (const part of ['NPM_TOKEN', 'secrets.levels.LOW', '—', 'secrets.scopes.project', '2', 'secrets.enabled']) expect(first).toContain(part)
    const second = textOfId(app, 'secret-row-s2')
    for (const part of ['secrets.levels.STANDARD', 'acme/app', 'secrets.disabled']) expect(second).toContain(part)
    const third = textOfId(app, 'secret-row-s3')
    for (const part of ['secrets.jobVariable', 'gone']) expect(third).toContain(part)
    expect(app.find('[data-stub="fleet-age"]')[0]?.props.iso).toBe('2026-01-02T00:00:00Z')
    app.unmount()
  })

  test('the admin scope reads the global list with the fleet keys', async () => {
    get.mockResolvedValue(page([row({ scope: 'GLOBAL', projectId: null })]))
    const app = await mountCard(['fleet.secret.read', 'fleet.secret.update'], { scope: { kind: 'global' }, repos: undefined })
    expect(get).toHaveBeenCalledWith('/fleet/secrets', { query: { size: '100' } })
    expect(textOfId(app, 'secret-row-s1')).toContain('secrets.scopes.global')
    expect(byId(app, 'secret-rotate-s1')).toBeDefined()
    expect(byId(app, 'secret-move-s1')).toBeUndefined()
    app.unmount()
  })

  test('says so when there is nothing yet', async () => {
    get.mockResolvedValue(page([]))
    const app = await mountCard()
    expect(textOfId(app, 'secrets-empty')).toContain('secrets.empty')
    expect(textOfId(app, 'secrets-empty')).toContain('secrets.emptyHint')
    app.unmount()
  })

  test('shows loading until the first answer', async () => {
    get.mockImplementation(() => new Promise(() => undefined))
    const app = await mountCard()
    expect(byId(app, 'secrets-loading')).toBeDefined()
    app.unmount()
  })

  test('without the read permission shows a note and reads nothing', async () => {
    const app = await mountCard([])
    expect(textOfId(app, 'secrets-no-access')).toBe('secrets.noReadPermission')
    expect(get).not.toHaveBeenCalled()
    app.unmount()
  })

  test('a refused read shows the same note', async () => {
    get.mockRejectedValue(failure(403, 'no', 40003))
    const app = await mountCard()
    expect(byId(app, 'secrets-no-access')).toBeDefined()
    app.unmount()
  })

  test('a failed read offers a retry', async () => {
    get.mockRejectedValueOnce(failure(500, 'down'))
    const app = await mountCard()
    const failed = byId(app, 'secrets-load-failed')
    expect(failed).toBeDefined()
    ;(failed?.props.onRetry as () => void)()
    await settle()
    expect(byId(app, 'secret-row-s1')).toBeDefined()
    app.unmount()
  })

  test('a retry shows loading, not the empty state, while the read is pending', async () => {
    get.mockRejectedValueOnce(failure(500, 'down')).mockImplementation(() => new Promise(() => undefined))
    const app = await mountCard()
    ;(byId(app, 'secrets-load-failed')?.props.onRetry as () => void)()
    await settle()
    expect(byId(app, 'secrets-loading')).toBeDefined()
    expect(byId(app, 'secrets-empty')).toBeUndefined()
    app.unmount()
  })

  test('pages forward and back', async () => {
    get.mockImplementation(async (_path, options) => options?.query?.current === '2'
      ? page([row({ id: 's4' })], { current: 2, total: 101, hasPrev: true })
      : page(rows, { total: 101, hasNext: true }))
    const app = await mountCard()
    await click(app, 'secrets-next')
    expect(byId(app, 'secret-row-s4')).toBeDefined()
    await click(app, 'secrets-prev')
    expect(byId(app, 'secret-row-s1')).toBeDefined()
    app.unmount()
  })

  test('steps back when a write leaves the page empty', async () => {
    let gone = false
    get.mockImplementation(async (_path, options) => {
      if (options?.query?.current !== '2') return page(rows, { total: 101, hasNext: !gone })
      return gone ? page([], { current: 2, total: 100, hasPrev: true }) : page([row({ id: 's4' })], { current: 2, total: 101, hasPrev: true })
    })
    remove.mockImplementation(async () => { gone = true })
    const app = await mountCard()
    await click(app, 'secrets-next')
    await pick(app, 'secret-delete-s4')
    await prove(app)
    expect(byId(app, 'secret-row-s1')).toBeDefined()
    app.unmount()
  })
})

describe('the low warning', () => {
  test('sits under a list that holds a Low secret', async () => {
    const app = await mountCard()
    expect(textOfId(app, 'secrets-low-warning')).toBe('secrets.lowHint')
    app.unmount()
  })

  test('is absent from a list with none', async () => {
    get.mockResolvedValue(page([row({ level: 'STANDARD' })]))
    const app = await mountCard()
    expect(byId(app, 'secrets-low-warning')).toBeUndefined()
    app.unmount()
  })

  test.each([
    ['secret-rotate-s1', true],
    ['secret-rotate-s2', false],
  ])('%s shows it in the form: %s', async (id, shown) => {
    const app = await mountCard()
    await pick(app, id)
    expect(textOfId(app, 'secret-form').includes('secrets.lowHint')).toBe(shown)
    app.unmount()
  })
})

describe('row controls are named after their secret', () => {
  const mountTable = async () => {
    const app = mountSfc(webFile('components', 'secrets', 'SecretTable.vue'), {
      props: { rows, repos, movable: true, canUpdate: true, canDelete: true, now: new Date() },
      components: secretUiStubs(),
      alias: secretMenuAlias(),
      globals: { useI18n: () => enI18n() },
    })
    await settle()
    return app
  }

  test.each([
    ['secret-actions-s1', 'Actions for NPM_TOKEN'],
    ['secret-rotate-s1', 'Rotate NPM_TOKEN'],
    ['secret-toggle-s1', 'Disable NPM_TOKEN'],
    ['secret-toggle-s2', 'Enable DEPLOY_KEY'],
    ['secret-delivery-s1', 'Deliver NPM_TOKEN to jobs'],
    ['secret-delivery-s3', 'Stop delivering OLD_KEY to jobs'],
    ['secret-move-s1', 'Move NPM_TOKEN'],
    ['secret-delete-s1', 'Delete NPM_TOKEN'],
  ])('%s is labelled %s', async (id, label) => {
    const app = await mountTable()
    expect(byId(app, id)?.props['aria-label']).toBe(label)
    app.unmount()
  })

  test('the actions column has a header only a screen reader sees', async () => {
    const app = await mountTable()
    const header = byId(app, 'secrets-actions-header')
    expect(header?.props.class).toBe('sr-only')
    expect(textOfId(app, 'secrets-actions-header')).toBe('Actions')
    app.unmount()
  })
})

describe('the table test ids', () => {
  test('each is on one element: the table, and the wrapper that scrolls it', async () => {
    const app = mountSfc(webFile('components', 'secrets', 'SecretTable.vue'), {
      props: { rows, repos, movable: true, canUpdate: true, canDelete: true, now: new Date() },
      components: { ...secretUiStubs(), Table: loadSfc(webFile('components', 'ui', 'table', 'Table.vue'), {}, { '~/lib/utils': { cn: (...names: unknown[]) => names.filter(Boolean).join(' ') } }) },
      alias: secretMenuAlias(),
      globals: { useI18n: () => enI18n() },
    })
    await settle()
    const tables = app.find('[data-testid="secrets-table"]')
    expect(tables.map((node) => node.tag)).toEqual(['table'])
    const wrappers = app.find('[data-testid="secrets-table-scroll"]')
    expect(wrappers.map((node) => node.tag)).toEqual(['div'])
    expect(wrappers[0]?.props).toMatchObject({ role: 'region', tabindex: 0 })
    app.unmount()
  })
})

describe('the move choices', () => {
  const choices = (app: Mounted, id: string) => app.find('[data-stub="dropdown-menu-radio-item"]')
    .filter(node => isInside(node, byId(app, `secret-move-${id}`)))
    .map(node => [node.props.value, app.textOf(node).trim()])
  const isInside = (node: FakeNode, parent: FakeNode | undefined): boolean =>
    node.parent !== null && (node.parent === parent || isInside(node.parent, parent))

  test('keeps the current value of a repo that is not among the choices', async () => {
    const app = await mountCard(ALL, { repos: [] })
    expect(choices(app, 's3')).toEqual([['project', 'secrets.scopes.project'], ['gone', 'gone']])
    app.unmount()
  })

  test('adds no extra choice for a repo already listed', async () => {
    const app = await mountCard()
    expect(choices(app, 's2')).toEqual([['project', 'secrets.scopes.project'], ['r1', 'acme/app']])
    app.unmount()
  })
})

describe('the row menu', () => {
  const mountTable = async (props: Record<string, unknown> = {}) => {
    const app = mountSfc(webFile('components', 'secrets', 'SecretTable.vue'), {
      props: { rows, repos, movable: true, canUpdate: true, canDelete: true, now: new Date(), ...props },
      components: secretUiStubs(),
      alias: secretMenuAlias(),
      globals: { useI18n: () => enI18n() },
    })
    await settle()
    return app
  }

  test('there is no trigger for a person who may neither update nor delete', async () => {
    const app = await mountTable({ canUpdate: false, canDelete: false })
    for (const id of ['s1', 's2', 's3']) expect(byId(app, `secret-actions-${id}`)).toBeUndefined()
    expect(app.find('[data-stub="dropdown-menu-content"]')).toEqual([])
    app.unmount()
  })

  test.each([
    ['secret-rotate-s1', 'rotate', 0],
    ['secret-toggle-s2', 'toggle', 1],
    ['secret-delivery-s3', 'delivery', 2],
    ['secret-delete-s2', 'remove', 1],
  ])('%s emits %s with its row, once the menu has closed', async (id, event, index) => {
    const app = await mountTable()
    ;(byId(app, id)?.props.onSelect as () => void)()
    await settle()
    expect(app.emitted()).toEqual([])
    const trigger = byId(app, `secret-actions-${rows[index]?.id}`) as FakeNode
    const emittedAtFocus: number[] = []
    Object.assign(trigger, { focus: () => emittedAtFocus.push(app.emitted().length) })
    expect(await closeMenu(app, id)).toBe(true)
    expect(emittedAtFocus).toEqual([0])
    expect(app.emitted()).toEqual([[rows[index]]])
    expect(app.emitted(event)).toEqual([[rows[index]]])
    app.unmount()
  })

  test('a menu closed without a choice keeps its own focus return and emits nothing', async () => {
    const app = await mountTable()
    expect(await closeMenu(app, 'secret-rotate-s1')).toBe(false)
    expect(app.emitted()).toEqual([])
    app.unmount()
  })

  test.each([
    ['s1', 'project'],
    ['s2', 'r1'],
    ['s3', 'gone'],
  ])('%s marks %s as its place, and choosing it emits nothing', async (id, current) => {
    const app = await mountTable()
    const props = byId(app, `secret-move-${id}`)?.props
    expect(props?.['model-value'] ?? props?.modelValue).toBe(current)
    expect(byId(app, `secret-move-${id}-${current}`)?.props.value).toBe(current)
    await moveTo(app, `secret-move-${id}`, current)
    expect(app.emitted()).toEqual([])
    app.unmount()
  })

  test.each([
    ['s1', 'r1', 0, 'r1'],
    ['s2', 'project', 1, null],
  ])('%s moving to %s emits the row and the place', async (id, choice, index, repoId) => {
    const app = await mountTable()
    await moveTo(app, `secret-move-${id}`, choice)
    expect(app.emitted('move')).toEqual([[rows[index], repoId]])
    app.unmount()
  })
})

describe('permissions', () => {
  test.each([
    ['read only', ['project.secret.read'], []],
    ['create', ['project.secret.read', 'project.secret.create'], ['secrets-add']],
    ['update', ['project.secret.read', 'project.secret.update'], ['secret-actions-s1', 'secret-rotate-s1', 'secret-toggle-s1', 'secret-delivery-s1', 'secret-move-s1']],
    ['delete', ['project.secret.read', 'project.secret.delete'], ['secret-actions-s1', 'secret-delete-s1']],
  ])('%s shows exactly its own controls', async (_name, keys, shown) => {
    const app = await mountCard(keys)
    for (const id of ['secrets-add', 'secret-actions-s1', 'secret-rotate-s1', 'secret-toggle-s1', 'secret-delivery-s1', 'secret-move-s1', 'secret-delete-s1']) {
      expect([id, byId(app, id) !== undefined]).toEqual([id, (shown as string[]).includes(id)])
    }
    app.unmount()
  })
})

describe('writes', () => {
  test('add collects the fields, asks for a proof, sends both and reloads', async () => {
    const app = await mountCard()
    await click(app, 'secrets-add')
    await type(app, 'secret-form-name', 'NEW_TOKEN')
    await type(app, 'secret-form-value', SENTINEL)
    await check(app, 'secret-form-deliver', true)
    await select(app, 'secret-form-repo', 'r1')
    await submit(app)
    expect(post).not.toHaveBeenCalled()
    expect(proof(app)?.props['data-body']).toBe('secrets.proof.add.body')
    const reads = listReads()
    await prove(app)
    expect(post).toHaveBeenCalledWith(PATH, { ...PROOF, name: 'NEW_TOKEN', level: 'LOW', value: SENTINEL, deliveries: ['JOB_VARIABLE'], repoId: 'r1' })
    expect(proof(app)).toBeUndefined()
    expect(byId(app, 'secret-form')).toBeUndefined()
    expect(toast.successes).toEqual(['secrets.toast.added'])
    expect(listReads()).toBe(reads + 1)
    await click(app, 'secrets-add')
    expect(valueOf(app, 'secret-form-value')).toBe('')
    app.unmount()
  })

  test('rotate sends only the value', async () => {
    const app = await mountCard()
    await rotateSecret(app)
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/s1`, { ...PROOF, value: SENTINEL })
    expect(toast.successes).toEqual(['secrets.toast.rotated'])
    app.unmount()
  })

  test.each([
    ['secret-toggle-s1', `${PATH}/s1`, { disabled: true }, 'disable', 'disabled'],
    ['secret-toggle-s2', `${PATH}/s2`, { disabled: false }, 'enable', 'enabled'],
    ['secret-delivery-s1', `${PATH}/s1`, { deliveries: ['JOB_VARIABLE'] }, 'deliverOn', 'deliveryOn'],
    ['secret-delivery-s3', `${PATH}/s3`, { deliveries: [] }, 'deliverOff', 'deliveryOff'],
  ])('%s goes through the proof dialog and reloads', async (id, path, fields, action, done) => {
    const app = await mountCard()
    await pick(app, id)
    expect(patch).not.toHaveBeenCalled()
    expect(proof(app)?.props['data-body']).toBe(`secrets.proof.${action}.body`)
    const reads = listReads()
    await prove(app)
    expect(patch).toHaveBeenCalledWith(path, { ...PROOF, ...fields })
    expect(toast.successes).toEqual([`secrets.toast.${done}`])
    expect(listReads()).toBe(reads + 1)
    app.unmount()
  })

  test('a Standard secret is offered the CI delivery, not the job variable', async () => {
    const app = await mountCard()
    expect(byId(app, 'secret-delivery-s2')?.props['aria-label']).toBe('secrets.ci.delivery.menuLabelOn')
    await pick(app, 'secret-delivery-s2')
    expect(proof(app)?.props['data-body']).toBe('secrets.ci.delivery.proofOn.body')
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/s2`, { ...PROOF, deliveries: ['CI_SECRET'] })
    expect(toast.successes).toEqual(['secrets.ci.delivery.toastOn'])
    app.unmount()
  })

  test.each([
    ['secret-move-s1', 'r1', 's1', { repoId: 'r1' }],
    ['secret-move-s2', 'project', 's2', { repoId: null }],
  ])('%s moves to %s', async (id, choice, secretId, fields) => {
    const app = await mountCard()
    await moveTo(app, id, choice)
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/${secretId}`, { ...PROOF, ...fields })
    expect(toast.successes).toEqual(['secrets.toast.moved'])
    app.unmount()
  })

  test('delete is confirmed first, then proven', async () => {
    let answer: (ok: boolean) => void = () => undefined
    confirm.mockImplementation(() => new Promise<boolean>((resolve) => { answer = resolve }))
    const app = await mountCard()
    await pick(app, 'secret-delete-s1')
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'secrets.delete.title', destructive: true }))
    expect(proof(app)).toBeUndefined()
    answer(true)
    await settle()
    const reads = listReads()
    await prove(app)
    expect(remove).toHaveBeenCalledWith(`${PATH}/s1`, { body: PROOF })
    expect(toast.successes).toEqual(['secrets.toast.deleted'])
    expect(listReads()).toBe(reads + 1)
    app.unmount()
  })

  test('a declined delete asks for no proof', async () => {
    confirm.mockResolvedValue(false)
    const app = await mountCard()
    await pick(app, 'secret-delete-s1')
    expect(proof(app)).toBeUndefined()
    expect(remove).not.toHaveBeenCalled()
    app.unmount()
  })
})

describe('refusals', () => {
  test.each([
    [403, 'Wrong password', 'Wrong password'],
    [401, 'Sign in', 'Sign in'],
    [429, 'Too Many Requests', 'secrets.errors.tooMany'],
    [429, 'Too many two-factor attempts, try again later', 'Too many two-factor attempts, try again later'],
  ])('a %i keeps the proof dialog open and the value for another try', async (status, message, shown) => {
    post.mockRejectedValueOnce(failure(status, message))
    const app = await mountCard()
    await addSecret(app)
    await prove(app)
    expect(proof(app)?.props['data-error']).toBe(shown)
    expect(valueOf(app, 'secret-form-value')).toBe(SENTINEL)
    await prove(app)
    expect(post).toHaveBeenLastCalledWith(PATH, expect.objectContaining({ value: SENTINEL }))
    expect(toast.successes).toEqual(['secrets.toast.added'])
    app.unmount()
  })

  test('abandoning a refused proof empties the value', async () => {
    post.mockRejectedValueOnce(failure(403, 'Wrong password'))
    const app = await mountCard()
    await addSecret(app)
    await prove(app)
    await closeProof(app)
    expect(proof(app)).toBeUndefined()
    expect(valueOf(app, 'secret-form-value')).toBe('')
    expect(valueOf(app, 'secret-form-name')).toBe('NEW_TOKEN')
    app.unmount()
  })

  test.each([
    ['duplicate name', failure(409, 'dup'), 'secret-form-name-error', 'secrets.errors.duplicate'],
    ['store down', failure(503, 'The secret store is unavailable'), 'secret-form-error', 'The secret store is unavailable'],
    ['field refused by the pipe', failure(400, 'bad', -2, { value: ['value must not be empty'] }), 'secret-form-value-error', 'value must not be empty'],
    ['property named by the message', failure(400, 'name is not valid for a secret', -2), 'secret-form-name-error', 'name is not valid for a secret'],
    ['property named in Chinese', failure(400, '机密的 deliveries 无效', -2), 'secret-form-deliveries-error', '机密的 deliveries 无效'],
    ['anything else', failure(500, 'boom'), 'secret-form-error', 'boom'],
  ])('%s closes the proof dialog and shows in the form', async (_name, err, id, shown) => {
    post.mockRejectedValueOnce(err)
    const app = await mountCard()
    await addSecret(app)
    await prove(app)
    expect(proof(app)).toBeUndefined()
    expect(textOfId(app, id)).toBe(shown)
    expect(valueOf(app, 'secret-form-value')).toBe('')
    expect(toast.errors).toEqual([])
    app.unmount()
  })

  test('a rotate conflict shows the API message, not the duplicate one', async () => {
    patch.mockRejectedValueOnce(failure(409, 'The secret changed while it was being updated'))
    const app = await mountCard()
    await rotateSecret(app)
    await prove(app)
    expect(textOfId(app, 'secret-form-error')).toBe('The secret changed while it was being updated')
    expect(valueOf(app, 'secret-form-value')).toBe('')
    app.unmount()
  })

  test.each(['add', 'rotate'])('an empty value on %s asks for no proof', async (mode) => {
    const app = await mountCard()
    if (mode === 'add') {
      await click(app, 'secrets-add')
      await type(app, 'secret-form-name', 'NEW_TOKEN')
    } else await pick(app, 'secret-rotate-s1')
    await submit(app)
    expect(textOfId(app, 'secret-form-value-error')).toBe('secrets.errors.valueRequired')
    expect(proof(app)).toBeUndefined()
    app.unmount()
  })

  test('a 429 with no API answer says there were too many attempts', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('[POST] "https://koda.invalid/api/x": 429'), { name: 'FetchError', status: 429 }))
    const app = await mountCard()
    await addSecret(app)
    await prove(app)
    expect(proof(app)?.props['data-error']).toBe('secrets.errors.tooMany')
    app.unmount()
  })

  test.each([
    ['add', () => post, addSecret],
    ['rotate', () => patch, rotateSecret],
  ])('an unanswered %s says so in the person\'s language and reads the list again', async (_mode, call, run) => {
    call().mockRejectedValueOnce(unanswered())
    const app = await mountCard()
    await run(app)
    const reads = listReads()
    await prove(app)
    expect(textOfId(app, 'secret-form-error')).toBe('common.networkError')
    expect(app.text()).not.toContain('koda.invalid')
    expect(valueOf(app, 'secret-form-value')).toBe('')
    expect(listReads()).toBe(reads + 1)
    app.unmount()
  })

  test.each([
    ['add', () => post, addSecret],
    ['rotate', () => patch, rotateSecret],
  ])('a refused %s reads the list again', async (_mode, call, run) => {
    call().mockRejectedValueOnce(failure(500, 'boom'))
    const app = await mountCard()
    await run(app)
    const reads = listReads()
    await prove(app)
    expect(listReads()).toBe(reads + 1)
    app.unmount()
  })

  test('an unanswered row action is a translated toast', async () => {
    patch.mockRejectedValueOnce(unanswered())
    const app = await mountCard()
    await pick(app, 'secret-toggle-s1')
    await prove(app)
    expect(toast.errors).toEqual(['common.networkError'])
    app.unmount()
  })

  test('rotating a secret that is gone closes the form, says so and reads the list again', async () => {
    patch.mockRejectedValueOnce(failure(404, 'Secret not found'))
    const app = await mountCard()
    await rotateSecret(app)
    const reads = listReads()
    get.mockResolvedValue(page(rows.slice(1)))
    await prove(app)
    expect(proof(app)).toBeUndefined()
    expect(byId(app, 'secret-form')).toBeUndefined()
    expect(toast.errors).toEqual(['Secret not found'])
    expect(listReads()).toBe(reads + 1)
    expect(byId(app, 'secret-row-s1')).toBeUndefined()
    app.unmount()
  })

  test('a failed row action reads the list again', async () => {
    patch.mockRejectedValueOnce(failure(404, 'Secret not found'))
    const app = await mountCard()
    await pick(app, 'secret-toggle-s1')
    const reads = listReads()
    get.mockResolvedValue(page(rows.slice(1)))
    await prove(app)
    expect(toast.errors).toEqual(['Secret not found'])
    expect(listReads()).toBe(reads + 1)
    expect(byId(app, 'secret-row-s1')).toBeUndefined()
    app.unmount()
  })

  test('a failed row action is a toast', async () => {
    patch.mockRejectedValueOnce(failure(503, 'The secret store is unavailable'))
    const app = await mountCard()
    await pick(app, 'secret-toggle-s1')
    await prove(app)
    expect(proof(app)).toBeUndefined()
    expect(toast.errors).toEqual(['The secret store is unavailable'])
    app.unmount()
  })
})

describe('focus after the proof dialog', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'document')
  })

  function spyOnValue(app: Mounted) {
    const focus = jest.fn()
    Object.assign(byId(app, 'secret-form-value') as FakeNode, { focus, setSelectionRange: jest.fn() })
    return focus
  }

  /** A document that finds the rendered nodes by id and records which of them was focused. */
  function trackFocus(app: Mounted): string[] {
    const focused: string[] = []
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        getElementById: (id: string) => app.one(`[id="${id}"]`) ? { focus: () => focused.push(id) } : null,
      },
    })
    return focused
  }

  test.each([
    ['add', addSecret],
    ['rotate', rotateSecret],
  ])('cancelling on %s focuses the value field of the form', async (_mode, run) => {
    const app = await mountCard()
    await run(app)
    const focus = spyOnValue(app)
    await closeProof(app)
    expect(focus).toHaveBeenCalledTimes(1)
    expect(closings.map((event) => event.defaultPrevented)).toEqual([true])
    app.unmount()
  })

  test('a failed write that leaves the form open focuses its value field', async () => {
    post.mockRejectedValueOnce(failure(500, 'boom'))
    const app = await mountCard()
    await addSecret(app)
    const focus = spyOnValue(app)
    await prove(app)
    expect(focus).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test.each([
    ['add', addSecret],
    ['rotate', rotateSecret],
  ])('a completed %s leaves the focus to the dialog', async (_mode, run) => {
    const app = await mountCard()
    await run(app)
    const focus = spyOnValue(app)
    await prove(app)
    expect(focus).not.toHaveBeenCalled()
    expect(closings.map((event) => event.defaultPrevented)).toEqual([false])
    app.unmount()
  })

  test.each([
    'secret-toggle-s1',
    'secret-delivery-s1',
    'secret-delete-s1',
  ])('cancelling %s returns focus to the row\'s menu button', async (id) => {
    const app = await mountCard()
    const focused = trackFocus(app)
    await pick(app, id)
    await closeProof(app)
    expect(focused).toEqual(['secret-actions-s1'])
    expect(closings.map((event) => event.defaultPrevented)).toEqual([true])
    app.unmount()
  })

  test('cancelling a move returns focus to the row\'s menu button', async () => {
    const app = await mountCard()
    const focused = trackFocus(app)
    await moveTo(app, 'secret-move-s1', 'r1')
    await closeProof(app)
    expect(focused).toEqual(['secret-actions-s1'])
    app.unmount()
  })

  test('after a delete the focus goes to the Add secret button', async () => {
    const app = await mountCard()
    const focused = trackFocus(app)
    await pick(app, 'secret-delete-s1')
    get.mockResolvedValue(page(rows.slice(1)))
    await prove(app)
    expect(byId(app, 'secret-row-s1')).toBeUndefined()
    expect(focused.at(-1)).toBe('secrets-add')
    app.unmount()
  })

  test('rotating a secret that is gone ends on the Add secret button', async () => {
    patch.mockRejectedValueOnce(failure(404, 'Secret not found'))
    const app = await mountCard()
    const focused = trackFocus(app)
    await rotateSecret(app)
    get.mockResolvedValue(page(rows.slice(1)))
    await prove(app)
    expect(focused.at(-1)).toBe('secrets-add')
    app.unmount()
  })

  test('a row that has gone sends a cancelled action to the Add secret button', async () => {
    patch.mockRejectedValueOnce(failure(403, 'Wrong password'))
    const app = await mountCard()
    const focused: string[] = []
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { getElementById: (id: string) => id === 'secrets-add' ? { focus: () => focused.push(id) } : null },
    })
    await pick(app, 'secret-toggle-s1')
    await closeProof(app)
    expect(focused).toEqual(['secrets-add'])
    expect(closings.map((event) => event.defaultPrevented)).toEqual([true])
    app.unmount()
  })

  test('a control that is gone leaves the focus to the dialog', async () => {
    patch.mockRejectedValueOnce(failure(404, 'Secret not found'))
    const app = await mountCard()
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { getElementById: () => null } })
    await pick(app, 'secret-toggle-s1')
    await prove(app)
    expect(closings.map((event) => event.defaultPrevented)).toEqual([false])
    app.unmount()
  })
})

test('the value appears in no toast, after success or failure', async () => {
  post.mockRejectedValueOnce(failure(500, 'boom'))
  const app = await mountCard()
  await addSecret(app)
  await prove(app)
  await type(app, 'secret-form-value', SENTINEL)
  await submit(app)
  await prove(app)
  expect(toast.calls.length).toBeGreaterThan(0)
  expect(JSON.stringify(toast.calls)).not.toContain(SENTINEL)
  app.unmount()
})

describe('locales', () => {
  const files = [
    ['components', 'SettingsSecretsCard.vue'],
    ['components', 'secrets', 'SecretFormDialog.vue'],
    ['components', 'secrets', 'SecretTable.vue'],
    ['components', 'secrets', 'SecretRowMenu.vue'],
    ['components', 'secrets', 'SecretTargetsDialog.vue'],
    ['components', 'secrets', 'SecretTargetList.vue'],
    ['components', 'secrets', 'SecretTargetForm.vue'],
    ['pages', 'admin', 'fleet', 'secrets.vue'],
    ['pages', '[project]', 'settings.vue'],
  ]
  const used = files.flatMap(parts => [...readFileSync(webFile(...parts), 'utf8').matchAll(/['`](secrets\.[\w.]*\w(?:\.\$\{[^}]+\})?)['`]/g)].map(m => m[1] ?? ''))
  /** What each templated key is filled with. */
  const filled: Record<string, string[]> = {
    'secrets.levels': ['LOW', 'STANDARD', 'HIGH'],
    'secrets.ci.state': ['synced', 'pending', 'failed', 'off', 'removing'],
    'secrets.ci.count': ['synced', 'pending', 'failed', 'off', 'removing'],
    'secrets.ci.form.kinds': ['GITHUB_REPO', 'GITHUB_ENVIRONMENT'],
    'secrets.ci.form.audience': ['general', 'githubRepository', 'githubEnvironment', 'gitlabOpen', 'gitlabProtected'],
    'secrets.ci.place': ['repository', 'protected', 'all'],
  }
  const expand = (key: string): string[] => {
    const prefix = key.slice(0, key.indexOf('.${'))
    return key.includes('${') ? (filled[prefix] ?? [key]).map(value => `${prefix}.${value}`) : [key]
  }
  const keys = [...new Set(used.flatMap(expand))]
  const block = (locale: string): unknown => JSON.parse(readFileSync(webFile('i18n', 'locales', `${locale}.json`), 'utf8')).secrets
  const leaves = (node: unknown, prefix: string): string[] => typeof node === 'string'
    ? [prefix]
    : Object.entries(node as Record<string, unknown>).flatMap(([name, child]) => leaves(child, `${prefix}.${name}`))

  test.each(['en', 'zh'])('%s has every key the screens use', (locale) => {
    expect(keys.length).toBeGreaterThan(40)
    const present = new Set(leaves(block(locale), 'secrets'))
    expect(keys.filter(key => !present.has(key))).toEqual([])
  })

  test('both locales have the same keys', () => {
    expect(leaves(block('zh'), 'secrets').sort()).toEqual(leaves(block('en'), 'secrets').sort())
  })
})

describe('CI copies', () => {
  const counts = (overrides: Record<string, number> = {}) => ({ synced: 0, pending: 0, failed: 0, off: 0, removing: 0, ...overrides })
  const ci = (overrides: Record<string, unknown> = {}) => row({ id: 'c1', name: 'CI_TOKEN', level: 'STANDARD', deliveries: ['CI_SECRET'], ciTargets: counts(), ...overrides })
  const withRows = (...records: unknown[]) => {
    get.mockImplementation(async (path) => path.endsWith('/targets') ? [] : page(records))
  }

  test.each([
    [counts({ synced: 2, failed: 1 }), 'secrets.ci.count.failedsecrets.ci.countSeparatorsecrets.ci.count.synced'],
    [counts({ off: 1 }), 'secrets.ci.count.off'],
    [counts(), '—'],
  ])('the CI column for %o', async (ciTargets, text) => {
    withRows(ci({ ciTargets }))
    const app = await mountCard()
    expect(textOfId(app, 'secret-ci-c1')).toBe(text)
    app.unmount()
  })

  test('the delivery column names the CI secret', async () => {
    withRows(ci())
    const app = await mountCard()
    expect(textOfId(app, 'secret-row-c1')).toContain('secrets.ci.delivery.label')
    app.unmount()
  })

  test.each([
    ['with targets and the update permission', ALL, counts({ synced: 1 }), true, true],
    ['with no targets', ALL, counts(), true, false],
    ['for a person who may only read', ['project.secret.read'], counts({ synced: 1 }), true, false],
  ])('the menu %s', async (_name, keys, ciTargets, targets, sync) => {
    withRows(ci({ ciTargets }))
    const app = await mountCard(keys as string[])
    expect(byId(app, 'secret-targets-c1') !== undefined).toBe(targets)
    expect(byId(app, 'secret-sync-c1') !== undefined).toBe(sync)
    app.unmount()
  })

  test.each([
    ['who may update', ALL, true],
    ['who may only read', ['project.secret.read'], false],
  ])('a secret without the delivery but with a failed removal keeps CI targets for a person %s', async (_name, keys, sync) => {
    withRows(ci({ deliveries: [], ciTargets: counts({ removing: 1 }) }))
    const app = await mountCard(keys as string[])
    expect(byId(app, 'secret-targets-c1')).toBeDefined()
    expect(byId(app, 'secret-sync-c1') !== undefined).toBe(sync)
    app.unmount()
  })

  test('a secret without the CI delivery has neither, and no menu for a reader', async () => {
    withRows(ci({ deliveries: [] }))
    const app = await mountCard(['project.secret.read'])
    for (const id of ['secret-targets-c1', 'secret-sync-c1', 'secret-actions-c1']) expect([id, byId(app, id)]).toEqual([id, undefined])
    app.unmount()
  })

  test('CI targets opens after the menu has closed, and closing it reads the list again', async () => {
    withRows(ci())
    const app = await mountCard()
    ;(byId(app, 'secret-targets-c1')?.props.onSelect as () => void)()
    await settle()
    expect(byId(app, 'secret-targets-dialog')).toBeUndefined()
    await closeMenu(app, 'secret-targets-c1')
    expect(byId(app, 'secret-targets-dialog')).toBeDefined()
    expect(get).toHaveBeenCalledWith(`${PATH}/c1/targets`)
    const reads = listReads()
    await click(app, 'ci-targets-close')
    expect(byId(app, 'secret-targets-dialog')).toBeUndefined()
    expect(listReads()).toBe(reads + 1)
    app.unmount()
  })

  test('the admin page reads all fleet repos for the targets of a global secret', async () => {
    get.mockImplementation(async (path, options) => {
      if (path.endsWith('/targets')) return []
      if (path !== '/fleet/repos') return page([ci({ scope: 'GLOBAL', projectId: null })])
      return options?.query?.current === '2'
        ? { records: [{ id: 'r9', owner: 'acme', name: 'two', provider: 'gitlab' }], hasNext: false }
        : { records: [{ id: 'r8', owner: 'acme', name: 'one', provider: 'github' }], hasNext: true }
    })
    const app = await mountCard(['fleet.secret.read', 'fleet.secret.update', 'fleet.repo.read'], { scope: { kind: 'global' }, repos: undefined })
    await pick(app, 'secret-targets-c1')
    expect(app.find('[data-stub="select-item"]').map(node => app.textOf(node))).toEqual(['acme/one', 'acme/two'])
    app.unmount()
  })

  test('Sync now posts without a proof and reads the list again', async () => {
    withRows(ci({ ciTargets: counts({ synced: 1 }) }))
    const app = await mountCard()
    const reads = listReads()
    await pick(app, 'secret-sync-c1')
    expect(post).toHaveBeenCalledWith(`${PATH}/c1/sync`)
    expect(proof(app)).toBeUndefined()
    expect(toast.successes).toEqual(['secrets.ci.toast.syncRequested'])
    // The targets as they stood, then the list.
    expect(get.mock.calls.slice(reads).map(([path]) => path)).toEqual([`${PATH}/c1/targets`, PATH])
    app.unmount()
  })

  test('a 429 on Sync now says to wait', async () => {
    post.mockRejectedValueOnce(failure(429, 'just requested'))
    withRows(ci({ ciTargets: counts({ synced: 1 }) }))
    const app = await mountCard()
    await pick(app, 'secret-sync-c1')
    expect(toast.errors).toEqual(['secrets.ci.syncTooSoon'])
    app.unmount()
  })

  test.each([
    ['ticked', true, false],
    ['unticked', false, true],
  ])('deleting a secret with targets asks about the copies: %s', async (_name, ticked, keepForgeCopies) => {
    withRows(ci({ ciTargets: counts({ synced: 1 }) }))
    const app = await mountCard()
    await pick(app, 'secret-delete-c1')
    expect(confirm).not.toHaveBeenCalled()
    expect(textOfId(app, 'ci-removal-dialog')).toContain('secrets.ci.removal.secretAlso')
    expect(byId(app, 'ci-removal-also')?.props.checked).toBe(true)
    if (!ticked) await check(app, 'ci-removal-also', false)
    await click(app, 'ci-removal-confirm')
    await prove(app)
    expect(remove).toHaveBeenCalledWith(`${PATH}/c1`, { body: { ...PROOF, keepForgeCopies } })
    app.unmount()
  })

  test.each([counts(), counts({ removing: 1 })])('deleting a secret with no live target %o is unchanged', async (ciTargets) => {
    withRows(ci({ ciTargets }))
    const app = await mountCard()
    await pick(app, 'secret-delete-c1')
    expect(byId(app, 'ci-removal-dialog')).toBeUndefined()
    await prove(app)
    expect(remove).toHaveBeenCalledWith(`${PATH}/c1`, { body: PROOF })
    app.unmount()
  })

  test('a change answered without counts keeps the ones on screen until the list is read', async () => {
    withRows(ci({ ciTargets: counts({ synced: 1 }) }))
    patch.mockResolvedValue(ci({ version: 3, ciTargets: null }))
    const app = await mountCard()
    await pick(app, 'secret-rotate-c1')
    await type(app, 'secret-form-value', SENTINEL)
    await submit(app)
    get.mockImplementation(() => new Promise(() => undefined))
    await prove(app)
    expect(patch).toHaveBeenCalled()
    expect(textOfId(app, 'secret-ci-c1')).toBe('secrets.ci.count.synced')
    app.unmount()
  })

  test.each([
    ['a live target', counts({ off: 1 }), 'secrets.proof.enable.bodyCi'],
    ['no target', counts(), 'secrets.proof.enable.body'],
    ['only a removal', counts({ removing: 1 }), 'secrets.proof.enable.body'],
  ])('enabling a secret with %s says what it does', async (_name, ciTargets, body) => {
    withRows(ci({ disabled: true, ciTargets }))
    const app = await mountCard()
    await pick(app, 'secret-toggle-c1')
    expect(confirm).not.toHaveBeenCalled()
    expect(proof(app)?.props['data-body']).toBe(body)
    app.unmount()
  })

  test('enabling reads the row again, so a target added meanwhile is said', async () => {
    let listed = 0
    get.mockImplementation(async () => {
      listed += 1
      return page([ci({ disabled: true, ciTargets: listed === 1 ? counts() : counts({ off: 1 }) })])
    })
    const app = await mountCard()
    await pick(app, 'secret-toggle-c1')
    expect(proof(app)?.props['data-body']).toBe('secrets.proof.enable.bodyCi')
    app.unmount()
  })

  test.each([true, false])('disabling a secret with targets asks first: %s', async (answer) => {
    confirm.mockResolvedValue(answer)
    withRows(ci({ ciTargets: counts({ synced: 1 }) }))
    const app = await mountCard()
    await pick(app, 'secret-toggle-c1')
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'secrets.ci.disable.title', body: 'secrets.ci.disable.body' }))
    expect(proof(app) !== undefined).toBe(answer)
    app.unmount()
  })

  /** The list as first read, then as it stands once somebody else has added a target. */
  const staleRows = () => {
    let listed = 0
    get.mockImplementation(async (path) => {
      if (path.endsWith('/targets')) return []
      listed += 1
      return page([ci({ ciTargets: listed === 1 ? counts() : counts({ synced: 1 }) })])
    })
  }

  test('deleting reads the row again, so a target added meanwhile is asked about', async () => {
    staleRows()
    const app = await mountCard()
    await pick(app, 'secret-delete-c1')
    expect(byId(app, 'ci-removal-dialog')).toBeDefined()
    expect(proof(app)).toBeUndefined()
    app.unmount()
  })

  test('disabling reads the row again, so a target added meanwhile is asked about', async () => {
    staleRows()
    const app = await mountCard()
    await pick(app, 'secret-toggle-c1')
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'secrets.ci.disable.title' }))
    app.unmount()
  })

  test.each(['secret-delete-c1', 'secret-toggle-c1'])('%s goes no further when the row cannot be read again', async (action) => {
    withRows(ci())
    const app = await mountCard()
    get.mockRejectedValue(failure(500, 'down'))
    await pick(app, action)
    expect(toast.errors).toEqual(['down'])
    expect(confirm).not.toHaveBeenCalled()
    expect(proof(app)).toBeUndefined()
    app.unmount()
  })

  test.each([
    [counts({ synced: 1, removing: 2 }), 'secrets.ci.count.syncedsecrets.ci.countSeparatorsecrets.ci.count.removing'],
    [counts({ failed: 1, removing: 1 }), 'secrets.ci.count.failedsecrets.ci.countSeparatorsecrets.ci.count.removing'],
  ])('the CI column always shows what is being removed: %o', async (ciTargets, text) => {
    withRows(ci({ ciTargets }))
    const app = await mountCard()
    expect(textOfId(app, 'secret-ci-c1')).toBe(text)
    app.unmount()
  })

  test.each([true, false])('turning CI off with live targets says so before any proof, and opens them: %s', async (answer) => {
    confirm.mockResolvedValue(answer)
    withRows(ci({ ciTargets: counts({ failed: 1 }) }))
    const app = await mountCard()
    await pick(app, 'secret-delivery-c1')
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'secrets.ci.turnOff.title', body: 'secrets.ci.turnOff.body', confirmLabel: 'secrets.ci.menu.targets' }))
    expect(proof(app)).toBeUndefined()
    expect(byId(app, 'secret-targets-dialog') !== undefined).toBe(answer)
    expect(patch).not.toHaveBeenCalled()
    app.unmount()
  })

  test('turning CI off with targets the counts missed shows the refusal of the API', async () => {
    patch.mockRejectedValueOnce(failure(409, 'Remove the CI targets of this secret first'))
    withRows(ci())
    const app = await mountCard()
    await pick(app, 'secret-delivery-c1')
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/c1`, { ...PROOF, deliveries: [] })
    expect(toast.errors).toEqual(['Remove the CI targets of this secret first'])
    app.unmount()
  })

  test('CI targets opened after a row menu sync shows the failed row as trying again', async () => {
    const failedRow = { id: 't1', repoId: 'r1', repo: 'acme/app', kind: 'GITHUB_REPO', environment: '', name: 'CI_TOKEN', state: 'failed', failure: 'provider_error', failedAt: '2026-01-01T00:00:00Z', version: null }
    get.mockImplementation(async (path) => path.endsWith('/targets') ? [failedRow] : page([ci({ ciTargets: counts({ failed: 1 }) })]))
    const app = await mountCard()
    await pick(app, 'secret-sync-c1')
    await pick(app, 'secret-targets-c1')
    expect(byId(app, 'ci-target-retrying-t1')).toBeDefined()
    app.unmount()
  })

  test.each([
    ['a project reader without the repo permission', ALL, { repos: [] }, 'secrets.ci.form.reposDenied'],
    ['a project whose repos failed to load', [...ALL, 'fleet.repo.read'], { repos: [], reposFailed: true }, 'secrets.ci.form.reposFailed'],
    ['a project with no repo', [...ALL, 'fleet.repo.read'], { repos: [] }, 'secrets.ci.form.noRepos'],
    ['the admin page without the repo permission', ['fleet.secret.read', 'fleet.secret.update'], { scope: { kind: 'global' }, repos: undefined }, 'secrets.ci.form.reposDenied'],
  ])('%s is told why there is nothing to choose', async (_name, keys, props, message) => {
    withRows(ci())
    const app = await mountCard(keys as string[], props as Record<string, unknown>)
    await pick(app, 'secret-targets-c1')
    expect(textOfId(app, 'ci-target-no-repos')).toBe(message)
    app.unmount()
  })

  test('a fleet repo list that fails to load says so', async () => {
    get.mockImplementation(async (path) => {
      if (path === '/fleet/repos') throw failure(500, 'down')
      return path.endsWith('/targets') ? [] : page([ci({ scope: 'GLOBAL' })])
    })
    const app = await mountCard(['fleet.secret.read', 'fleet.secret.update', 'fleet.repo.read'], { scope: { kind: 'global' }, repos: undefined })
    await pick(app, 'secret-targets-c1')
    expect(textOfId(app, 'ci-target-no-repos')).toBe('secrets.ci.form.reposFailed')
    app.unmount()
  })

  test('the add form offers CI for a Standard secret and drops a tick made for another level', async () => {
    const app = await mountCard()
    await click(app, 'secrets-add')
    await check(app, 'secret-form-deliver', true)
    await click(app, 'secret-form-level-STANDARD')
    expect(textOfId(app, 'secret-form')).toContain('secrets.ci.delivery.check')
    expect(byId(app, 'secret-form-deliver')?.props.checked).toBe(false)
    await check(app, 'secret-form-deliver', true)
    await type(app, 'secret-form-name', 'NEW_TOKEN')
    await type(app, 'secret-form-value', SENTINEL)
    await submit(app)
    await prove(app)
    expect(post).toHaveBeenCalledWith(PATH, expect.objectContaining({ level: 'STANDARD', deliveries: ['CI_SECRET'] }))
    app.unmount()
  })
})
