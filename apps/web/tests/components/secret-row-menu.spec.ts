/** A masked secret from the table: what it shows, and every change to its masking behind a proof of identity. */
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { i18nStub, toastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { byId, pick, secretMenuAlias, secretUiStubs, settle, submit, textOfId, type, valueOf } from '../helpers/secrets-harness'
import * as apiModule from '../../composables/useApi'

const PATH = '/projects/web/secrets'
const PROOF = { password: 'pw' }
const HOSTS = ['api.example.com']

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 's1', scope: 'PROJECT', projectId: 'p1', repoId: null, name: 'API_KEY', level: 'STANDARD', deliveries: ['MASKED_VARIABLE'],
  maskHosts: HOSTS, version: 1, storeId: 'main', disabled: false, createdById: 'u1', updatedById: 'u1',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', ...overrides,
})
const rows = [
  row(),
  row({ id: 's2', name: 'CI_KEY', deliveries: ['CI_SECRET'], maskHosts: [] }),
  row({ id: 's3', name: 'BOTH_KEY', deliveries: ['MASKED_VARIABLE', 'CI_SECRET'] }),
  row({ id: 's4', name: 'LOW_KEY', level: 'LOW', deliveries: ['JOB_VARIABLE'], maskHosts: [] }),
]

const get = jest.fn<(path: string) => Promise<unknown>>()
const patch = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
let toast = toastRecorder()

const Proof = defineComponent({
  props: ['title', 'body'],
  emits: ['confirm', 'close', 'closeAutoFocus'],
  inheritAttrs: false,
  setup: (props, { emit }) => () => h('x-proof', { 'data-body': props.body, onConfirm: (proof: unknown) => emit('confirm', proof) }),
})
const proof = (app: Mounted) => app.one('x-proof')
async function prove(app: Mounted): Promise<void> {
  const confirmProof = proof(app)?.props.onConfirm as (value: unknown) => void
  confirmProof(PROOF)
  await settle()
}

async function mountCard(): Promise<Mounted> {
  const keys = ['project.secret.read', 'project.secret.update']
  const app = mountSfc(webFile('components', 'SettingsSecretsCard.vue'), {
    props: { scope: { kind: 'project', slug: 'web' }, repos: [] },
    components: { ...secretUiStubs(), IdentityProofDialog: Proof },
    alias: { '~/composables/useApi': apiModule, ...secretMenuAlias() },
    globals: {
      useApi: () => ({ $api: { get, patch } }),
      useI18n: () => i18nStub(),
      useAppToast: () => toast,
      useConfirm: () => ({ confirm: async () => true }),
      useProjectPermissions: () => projectPermissionsStub(keys),
      useGlobalPermissions: () => projectPermissionsStub(keys),
    },
  })
  await settle()
  return app
}

beforeEach(() => {
  toast = toastRecorder()
  get.mockReset().mockResolvedValue({ records: rows, current: 1, total: rows.length, hasNext: false, hasPrev: false })
  patch.mockReset().mockResolvedValue(row())
})

/**
 * The first mount of the real card compiles it and every module it imports, which is slow on a loaded
 * machine (this suite runs beside the other packages' suites). The warm-up pays that cost in a hook with
 * its own budget, so no test's own five seconds carries it.
 */
beforeAll(async () => {
  get.mockResolvedValue({ records: [], current: 1, total: 0, hasNext: false, hasPrev: false })
  const warm = await mountCard()
  warm.unmount()
}, 60_000)

describe('a masked secret in the table', () => {
  test('says it is masked and names its hosts', async () => {
    const app = await mountCard()
    expect(textOfId(app, 'secret-row-s1')).toContain('secrets.masked.label')
    expect(textOfId(app, 'secret-mask-hosts-s1')).toBe('api.example.com')
    expect(textOfId(app, 'secret-row-s3')).toContain('secrets.ci.delivery.label')
    expect(byId(app, 'secret-mask-hosts-s2')).toBeUndefined()
    app.unmount()
  })
})

describe('the masking actions', () => {
  test('are offered by what the row has, and never to a Low secret', async () => {
    const app = await mountCard()
    const shown = (id: string) => byId(app, id) !== undefined
    expect([shown('secret-hosts-s1'), shown('secret-mask-s1')]).toEqual([true, true])
    expect([shown('secret-hosts-s2'), shown('secret-mask-s2')]).toEqual([false, true])
    expect([shown('secret-hosts-s4'), shown('secret-mask-s4')]).toEqual([false, false])
    expect(textOfId(app, 'secret-mask-s1')).toBe('secrets.masked.actionOff')
    expect(textOfId(app, 'secret-mask-s2')).toBe('secrets.masked.actionOn')
    app.unmount()
  })

  test('edits the hosts behind a proof', async () => {
    const app = await mountCard()
    await pick(app, 'secret-hosts-s3')
    expect(valueOf(app, 'secret-form-hosts')).toBe('api.example.com')
    await type(app, 'secret-form-hosts', 'Files.example.com')
    await submit(app)
    expect(patch).not.toHaveBeenCalled()
    expect(proof(app)?.props['data-body']).toBe('secrets.masked.proofHosts.body')
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/s3`, { ...PROOF, deliveries: ['MASKED_VARIABLE', 'CI_SECRET'], maskHosts: ['files.example.com'] })
    expect(byId(app, 'secret-form')).toBeUndefined()
    expect(toast.successes).toEqual(['secrets.masked.toastHosts'])
    app.unmount()
  })

  test('turns masking on with its hosts, keeping the CI delivery', async () => {
    const app = await mountCard()
    await pick(app, 'secret-mask-s2')
    await type(app, 'secret-form-hosts', 'api.example.com')
    await submit(app)
    expect(proof(app)?.props['data-body']).toBe('secrets.masked.proofOn.body')
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/s2`, { ...PROOF, deliveries: ['CI_SECRET', 'MASKED_VARIABLE'], maskHosts: ['api.example.com'] })
    expect(toast.successes).toEqual(['secrets.masked.toastOn'])
    app.unmount()
  })

  test('turns masking off behind a proof, keeping the CI delivery', async () => {
    const app = await mountCard()
    await pick(app, 'secret-mask-s3')
    expect(patch).not.toHaveBeenCalled()
    expect(proof(app)?.props['data-body']).toBe('secrets.masked.proofOff.body')
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/s3`, { ...PROOF, deliveries: ['CI_SECRET'], maskHosts: [] })
    expect(toast.successes).toEqual(['secrets.masked.toastOff'])
    app.unmount()
  })

  test.each([
    ['secret-delivery-s1', 's1', ['MASKED_VARIABLE', 'CI_SECRET']],
    ['secret-delivery-s3', 's3', ['MASKED_VARIABLE']],
  ])('%s reads the row again and switches CI, leaving the hosts to the API', async (id, secretId, deliveries) => {
    const app = await mountCard()
    const reads = get.mock.calls.length
    await pick(app, id)
    expect(get.mock.calls.length).toBe(reads + 1)
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/${secretId}`, { ...PROOF, deliveries })
    app.unmount()
  })

  /** The list as first read, then as someone else has left one of its rows. */
  const changedElsewhere = async (id: string, change: Record<string, unknown>): Promise<Mounted> => {
    const app = await mountCard()
    const records = rows.map((other) => (other.id === id ? { ...other, ...change } : other))
    get.mockResolvedValue({ records, current: 1, total: records.length, hasNext: false, hasPrev: false })
    return app
  }

  test.each([
    ['keeps masking switched on since the list was read', 'secret-delivery-s2', 's2',
      { deliveries: ['CI_SECRET', 'MASKED_VARIABLE'], maskHosts: HOSTS }, { deliveries: ['MASKED_VARIABLE'] }],
    ['does not switch masking back on', 'secret-delivery-s1', 's1',
      { deliveries: [], maskHosts: [] }, { deliveries: ['CI_SECRET'] }],
    ['does not add CI twice', 'secret-delivery-s1', 's1',
      { deliveries: ['MASKED_VARIABLE', 'CI_SECRET'] }, { deliveries: ['MASKED_VARIABLE', 'CI_SECRET'] }],
    ['stops masking without restoring a removed CI delivery', 'secret-mask-s3', 's3',
      { deliveries: ['MASKED_VARIABLE'] }, { deliveries: [], maskHosts: [] }],
    ['stops masking that is off already', 'secret-mask-s3', 's3',
      { deliveries: ['CI_SECRET'], maskHosts: [] }, { deliveries: ['CI_SECRET'] }],
  ])('%s', async (_case, item, secretId, change, fields) => {
    const app = await changedElsewhere(secretId, change)
    await pick(app, item)
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/${secretId}`, { ...PROOF, ...fields })
    app.unmount()
  })

  test.each([
    ['turning masking on', 'secret-mask-s2', 's2', { deliveries: [] }, ['MASKED_VARIABLE']],
    ['editing the hosts', 'secret-hosts-s3', 's3', { deliveries: ['MASKED_VARIABLE'] }, ['MASKED_VARIABLE']],
  ])('%s reads the row again, keeping a delivery changed while the form was open', async (_case, item, secretId, change, deliveries) => {
    const app = await mountCard()
    await pick(app, item)
    await type(app, 'secret-form-hosts', 'files.example.com')
    const records = rows.map((other) => (other.id === secretId ? { ...other, ...change } : other))
    get.mockResolvedValue({ records, current: 1, total: records.length, hasNext: false, hasPrev: false })
    await submit(app)
    await prove(app)
    expect(patch).toHaveBeenCalledWith(`${PATH}/${secretId}`, { ...PROOF, deliveries, maskHosts: ['files.example.com'] })
    app.unmount()
  })

  test('asks nothing, and closes the hosts form, for a secret that is gone when it is sent', async () => {
    const app = await mountCard()
    await pick(app, 'secret-hosts-s1')
    get.mockResolvedValue({ records: rows.slice(1), current: 1, total: 3, hasNext: false, hasPrev: false })
    await submit(app)
    expect(proof(app)).toBeUndefined()
    expect(byId(app, 'secret-form')).toBeUndefined()
    app.unmount()
  })

  test('keeps the hosts form, and asks nothing, when the row cannot be read again', async () => {
    const app = await mountCard()
    await pick(app, 'secret-hosts-s1')
    await type(app, 'secret-form-hosts', 'files.example.com')
    get.mockRejectedValueOnce(new apiModule.ApiError(-1, 'unavailable', undefined, 503))
    await submit(app)
    expect(proof(app)).toBeUndefined()
    expect(valueOf(app, 'secret-form-hosts')).toBe('files.example.com')
    expect(toast.errors).toHaveLength(1)
    app.unmount()
  })

  test.each(['secret-delivery-s1', 'secret-mask-s1'])('%s asks nothing for a secret that is gone', async (item) => {
    const app = await mountCard()
    get.mockResolvedValue({ records: rows.slice(1), current: 1, total: 3, hasNext: false, hasPrev: false })
    await pick(app, item)
    expect(proof(app)).toBeUndefined()
    expect(byId(app, 'secret-row-s1')).toBeUndefined()
    app.unmount()
  })

  test.each([
    ['CI_KEY', 'secrets.masked.valueNotMaskable', false],
    ['GITHUB_TOKEN', 'deliveries is not valid for a secret', true],
  ])('says why masking %s was refused', async (name, message, advised) => {
    get.mockResolvedValue({ records: [row({ id: 's2', name, deliveries: ['CI_SECRET'], maskHosts: [] })], current: 1, total: 1, hasNext: false, hasPrev: false })
    patch.mockRejectedValueOnce(new apiModule.ApiError(-2, 'deliveries is not valid for a secret', undefined, 400))
    const app = await mountCard()
    await pick(app, 'secret-mask-s2')
    await type(app, 'secret-form-hosts', 'api.example.com')
    await submit(app)
    await prove(app)
    expect(textOfId(app, 'secret-form-error')).toBe(message)
    expect(byId(app, 'secret-form-delivery-reserved') !== undefined).toBe(advised)
    app.unmount()
  })

  test('keeps the hosts form open and words a refusal of the hosts itself', async () => {
    patch.mockRejectedValueOnce(new apiModule.ApiError(-2, 'maskHosts is not valid for a secret', undefined, 400))
    const app = await mountCard()
    await pick(app, 'secret-hosts-s1')
    await type(app, 'secret-form-hosts', 'api_1.example.com')
    await submit(app)
    await prove(app)
    expect(textOfId(app, 'secret-hosts-error')).toBe('secrets.masked.hostRefused')
    expect(valueOf(app, 'secret-form-hosts')).toBe('api_1.example.com')
    app.unmount()
  })
})
