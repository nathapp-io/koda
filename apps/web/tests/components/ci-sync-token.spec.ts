/** The CI sync token of one GitLab repo: who sees what, saving and removing, and that the token is not kept. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { defineComponent, getCurrentInstance, h } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { byId, click, secretUiStubs, settle, textOfId, type, valueOf } from '../helpers/secrets-harness'
import * as apiModule from '../../composables/useApi'

const PATH = '/projects/web/fleet/repos/r1/ci-token'
const PROOF = { password: 'pw' }
const TOKEN = 'sync-token-sentinel-0000'
const READ = 'project.secret.read'
const UPDATE = 'project.secret.update'

const unset = { configured: false, username: null, expiresAt: null, invalid: false, savedAt: null }
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
const saved = (over: Record<string, unknown> = {}) => ({
  configured: true, username: 'koda-bot', expiresAt: inDays(90), invalid: false, savedAt: '2026-01-03T10:00:00.000Z', ...over,
})

const get = jest.fn<(path: string) => Promise<unknown>>()
const put = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
const remove = jest.fn<(path: string, options: unknown) => Promise<unknown>>()
const confirm = jest.fn<(options: Record<string, unknown>) => Promise<boolean>>()
let toast = toastRecorder()

/** The component's own listener: a stub's `emit` goes nowhere once it is unmounted. */
let confirmListener: ((value: unknown) => void) | undefined
const Proof = defineComponent({
  props: ['title', 'body', 'confirmLabel', 'saving', 'error'],
  emits: ['confirm', 'close', 'closeAutoFocus'],
  inheritAttrs: false,
  setup: (props, { emit }) => {
    confirmListener = getCurrentInstance()?.vnode.props?.onConfirm as (value: unknown) => void
    return () => h('x-proof', {
      'data-title': props.title, 'data-body': props.body, 'data-error': props.error,
      onConfirm: (proof: unknown) => emit('confirm', proof), onClose: () => emit('close'),
      onCloseAutoFocus: (event: unknown) => emit('closeAutoFocus', event),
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
async function submitToken(app: Mounted): Promise<void> {
  (byId(app, 'ci-sync-token-form')?.props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined })
  await settle()
}

const events: string[] = []
async function mountToken(keys: readonly string[] = [READ, UPDATE], props: Record<string, unknown> = {}): Promise<Mounted> {
  const app = mountSfc(webFile('components', 'secrets', 'CiSyncToken.vue'), {
    props: { slug: 'web', repoId: 'r1', onSaved: () => events.push('saved'), onRemoved: () => events.push('removed'), ...props },
    components: { ...secretUiStubs(), IdentityProofDialog: Proof },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      useApi: () => ({ $api: { get, put, delete: remove } }),
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      useConfirm: () => ({ confirm }),
      useProjectPermissionsFor: () => projectPermissionsStub(keys),
    },
  })
  await settle()
  return app
}

async function typeAndSubmit(app: Mounted, token = TOKEN): Promise<void> {
  await type(app, 'ci-sync-token-value', token)
  await submitToken(app)
}

/** Every prop of every node, so a token left in an attribute is found too. */
const rendered = (node: FakeNode): string =>
  [node.text, ...Object.values(node.props).map(String), ...node.children.map(rendered)].join(' ')

const failure = (status: number, message: string, errors?: Record<string, string[]>) =>
  new apiModule.ApiError(errors ? -2 : status, message, errors, status)

beforeEach(() => {
  events.length = 0
  toast = toastRecorder()
  get.mockReset().mockResolvedValue(unset)
  put.mockReset().mockResolvedValue(saved())
  remove.mockReset().mockResolvedValue({ deleted: true })
  confirm.mockReset().mockResolvedValue(true)
})

describe('who sees what', () => {
  test('without read or update there is nothing, and nothing is asked', async () => {
    const app = await mountToken([])
    expect(byId(app, 'ci-sync-token')).toBeUndefined()
    expect(get).not.toHaveBeenCalled()
    app.unmount()
  })

  test('read alone shows the state and no way to change it', async () => {
    get.mockResolvedValue(saved())
    const app = await mountToken([READ])
    expect(get).toHaveBeenCalledWith(PATH)
    expect(byId(app, 'ci-sync-token-state')).toBeDefined()
    for (const id of ['ci-sync-token-form', 'ci-sync-token-value', 'ci-sync-token-save', 'ci-sync-token-remove']) {
      expect([id, byId(app, id)]).toEqual([id, undefined])
    }
    app.unmount()
  })

  test('update without read shows the form and no state', async () => {
    const app = await mountToken([UPDATE])
    expect(get).not.toHaveBeenCalled()
    expect(byId(app, 'ci-sync-token-form')).toBeDefined()
    expect(byId(app, 'ci-sync-token-state')).toBeUndefined()
    expect(byId(app, 'ci-sync-token-remove')).toBeUndefined()
    app.unmount()
  })
})

describe('the state', () => {
  test('says what the token is for and what it needs', async () => {
    const app = await mountToken()
    const text = textOfId(app, 'ci-sync-token')
    for (const part of ['CI sync token', 'never given to a job', 'api scope', 'Maintainer', 'Not set']) expect(text).toContain(part)
    expect(byId(app, 'ci-sync-token-remove')).toBeUndefined()
    app.unmount()
  })

  test('shows the account, when saved and the expiry', async () => {
    get.mockResolvedValue(saved({ expiresAt: '2099-05-06T00:00:00.000Z' }))
    const app = await mountToken()
    const text = textOfId(app, 'ci-sync-token-state')
    for (const part of ['koda-bot', 'Saved 2026-01-03', 'Expires 2099-05-06']) expect(text).toContain(part)
    expect(byId(app, 'ci-sync-token-expiry')).toBeUndefined()
    expect(byId(app, 'ci-sync-token-invalid')).toBeUndefined()
    app.unmount()
  })

  test('leaves out what is not known', async () => {
    get.mockResolvedValue(saved({ username: '', expiresAt: null }))
    const app = await mountToken()
    const text = textOfId(app, 'ci-sync-token-state')
    expect(text).not.toContain('GitLab account')
    expect(text).not.toContain('Expires')
    app.unmount()
  })

  test.each([
    [13, 'within 14 days'],
    [-1, 'has expired'],
  ])('an expiry %i days away is warned about', async (days, words) => {
    get.mockResolvedValue(saved({ expiresAt: inDays(days) }))
    const app = await mountToken()
    expect(textOfId(app, 'ci-sync-token-expiry')).toContain(words)
    app.unmount()
  })

  test('an expiry 15 days away is not', async () => {
    get.mockResolvedValue(saved({ expiresAt: inDays(15) }))
    const app = await mountToken()
    expect(byId(app, 'ci-sync-token-expiry')).toBeUndefined()
    app.unmount()
  })

  test('says GitLab refused it', async () => {
    get.mockResolvedValue(saved({ invalid: true }))
    const app = await mountToken()
    expect(textOfId(app, 'ci-sync-token-invalid')).toContain('GitLab refused this token')
    app.unmount()
  })

  test('a failed read can be retried', async () => {
    get.mockRejectedValueOnce(failure(500, 'down'))
    const app = await mountToken()
    expect(byId(app, 'ci-sync-token-state')).toBeUndefined()
    ;(byId(app, 'ci-sync-token-failed')?.props.onRetry as () => void)()
    await settle()
    expect(byId(app, 'ci-sync-token-state')).toBeDefined()
    app.unmount()
  })
})

describe('saving', () => {
  test('the field is masked and kept from autofill', async () => {
    const app = await mountToken()
    const field = byId(app, 'ci-sync-token-value')
    expect(field?.props.autocomplete).toBe('off')
    expect(JSON.stringify(field?.props.style)).toContain('security')
    app.unmount()
  })

  test('asks for a proof, then sends the token in the body only and empties the field', async () => {
    const app = await mountToken()
    await typeAndSubmit(app)
    expect(put).not.toHaveBeenCalled()
    await prove(app)
    expect(put).toHaveBeenCalledWith(PATH, { ...PROOF, token: TOKEN })
    expect(valueOf(app, 'ci-sync-token-value')).toBe('')
    expect(proof(app)).toBeUndefined()
    expect(toast.successes).toEqual(['Token saved. Failed copies are tried again.'])
    expect(events).toEqual(['saved'])
    expect(textOfId(app, 'ci-sync-token-state')).toContain('koda-bot')
    expect(rendered(app.root)).not.toContain(TOKEN)
    expect(JSON.stringify([toast.calls, get.mock.calls, confirm.mock.calls])).not.toContain(TOKEN)
    app.unmount()
  })

  test('an empty token is refused here', async () => {
    const app = await mountToken()
    await submitToken(app)
    expect(textOfId(app, 'ci-sync-token-error')).toBe('Enter a token')
    expect(proof(app)).toBeUndefined()
    app.unmount()
  })

  test('closing the proof empties the field and sends nothing', async () => {
    const app = await mountToken()
    await typeAndSubmit(app)
    await closeProof(app)
    expect(valueOf(app, 'ci-sync-token-value')).toBe('')
    expect(put).not.toHaveBeenCalled()
    app.unmount()
  })

  test.each([
    ['GitLab refusing it', failure(422, 'The GitLab token could not be used: GitLab refused it'), 'The GitLab token could not be used: GitLab refused it'],
    ['a refused field', failure(422, 'bad', { token: ['token has a bad format'] }), 'token has a bad format'],
    ['anything else', failure(503, 'The secret store is not available'), 'The secret store is not available'],
  ])('%s is shown beside the field, which is emptied', async (_name, err, words) => {
    put.mockRejectedValueOnce(err)
    const app = await mountToken()
    await typeAndSubmit(app)
    await prove(app)
    expect(proof(app)).toBeUndefined()
    expect(textOfId(app, 'ci-sync-token-error')).toBe(words)
    expect(valueOf(app, 'ci-sync-token-value')).toBe('')
    expect(events).toEqual([])
    expect(rendered(app.root)).not.toContain(TOKEN)
    expect(JSON.stringify(toast.calls)).not.toContain(TOKEN)
    app.unmount()
  })

  test.each([
    [403, 'Wrong password', 'Wrong password'],
    [429, 'Too Many Requests', 'Too many attempts. Wait a moment, then try again.'],
  ])('a %i keeps the proof dialog open', async (status, message, shown) => {
    put.mockRejectedValueOnce(failure(status, message))
    const app = await mountToken()
    await typeAndSubmit(app)
    await prove(app)
    expect(proof(app)?.props['data-error']).toBe(shown)
    await closeProof(app)
    expect(valueOf(app, 'ci-sync-token-value')).toBe('')
    app.unmount()
  })

  test('a trailing line break is warned about and can be removed', async () => {
    const app = await mountToken()
    await type(app, 'ci-sync-token-value', `${TOKEN}\n`)
    expect(textOfId(app, 'ci-sync-token-r1-trailing-break')).toContain('ends with a line break')
    await click(app, 'ci-sync-token-r1-remove-break')
    expect(valueOf(app, 'ci-sync-token-value')).toBe(TOKEN)
    app.unmount()
  })
})

describe('removing', () => {
  test('warns about the copies, asks for a proof, then sends it in the body', async () => {
    get.mockResolvedValue(saved())
    const app = await mountToken()
    await click(app, 'ci-sync-token-remove')
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      body: 'GitLab copies stop updating and stay as they are. Koda can then no longer remove them, so they stay readable even if the secret is disabled or deleted.',
      destructive: true,
    })
    expect(remove).not.toHaveBeenCalled()
    await prove(app)
    expect(remove).toHaveBeenCalledWith(PATH, { body: PROOF })
    expect(textOfId(app, 'ci-sync-token-state')).toContain('Not set')
    expect(events).toEqual(['removed'])
    app.unmount()
  })

  test('a dismissed warning removes nothing', async () => {
    get.mockResolvedValue(saved())
    confirm.mockResolvedValue(false)
    const app = await mountToken()
    await click(app, 'ci-sync-token-remove')
    expect(proof(app)).toBeUndefined()
    app.unmount()
  })
})

describe('the repo changing under it', () => {
  const OTHER = '/projects/web/fleet/repos/r2/ci-token'
  async function move(app: Mounted): Promise<void> {
    app.setProps({ repoId: 'r2' })
    await settle()
  }

  test('drops what was typed and works for the new repo', async () => {
    get.mockImplementation(async (path) => (path === OTHER ? saved({ username: 'other-bot' }) : unset))
    const app = await mountToken()
    await type(app, 'ci-sync-token-value', TOKEN)

    await move(app)

    expect(valueOf(app, 'ci-sync-token-value')).toBe('')
    expect(textOfId(app, 'ci-sync-token-state')).toContain('other-bot')
    await typeAndSubmit(app, 'sync-token-for-r2')
    await prove(app)
    expect(put.mock.calls).toEqual([[OTHER, { ...PROOF, token: 'sync-token-for-r2' }]])
    app.unmount()
  })

  test('abandons a write still waiting for its proof', async () => {
    const app = await mountToken()
    await typeAndSubmit(app)
    const confirmed = proof(app)?.props.onConfirm as (value: unknown) => void

    await move(app)
    confirmed(PROOF)
    await settle()

    expect(proof(app)).toBeUndefined()
    expect(put).not.toHaveBeenCalled()
    app.unmount()
  })

  test('a late answer about the old repo is not shown', async () => {
    let answer: (value: unknown) => void = () => undefined
    get.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const app = await mountToken()

    await move(app)
    answer(saved({ username: 'old-bot' }))
    await settle()

    expect(textOfId(app, 'ci-sync-token-state')).toBe('Not set')
    app.unmount()
  })
})

describe('leaving', () => {
  test('unmounting drops the token waiting for its proof', async () => {
    const app = await mountToken()
    await typeAndSubmit(app)

    app.unmount()
    confirmListener?.(PROOF)
    await settle()

    expect(put).not.toHaveBeenCalled()
  })

  test('the closing proof dialog gives the focus to the token field', async () => {
    const app = await mountToken()
    const field = byId(app, 'ci-sync-token-value') as FakeNode
    const focus = jest.fn()
    Object.assign(field, { focus, setSelectionRange: jest.fn() })
    await typeAndSubmit(app)
    const preventDefault = jest.fn()

    ;(proof(app)?.props.onCloseAutoFocus as (event: unknown) => void)({ preventDefault })

    expect(focus).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    app.unmount()
  })
})

describe('a failed remove', () => {
  test('is said, and the token is still shown as saved', async () => {
    get.mockResolvedValue(saved())
    remove.mockRejectedValueOnce(failure(500, 'The token could not be removed'))
    const app = await mountToken()
    await click(app, 'ci-sync-token-remove')
    await prove(app)

    expect(toast.errors).toEqual(['The token could not be removed'])
    expect(proof(app)).toBeUndefined()
    expect(textOfId(app, 'ci-sync-token-state')).toContain('koda-bot')
    expect(events).toEqual([])
    app.unmount()
  })
})
