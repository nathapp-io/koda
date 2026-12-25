/** The secret store panel: which store holds which level, and in what state. It reads and changes nothing. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { byId, click, secretUiStubs, settle, textOfId } from '../helpers/secrets-harness'
import * as apiModule from '../../composables/useApi'

const get = jest.fn<(path: string) => Promise<unknown>>()

const store = (id: string, overrides: Record<string, unknown> = {}) => ({ id, kind: 'openbao', reachable: true, locked: false, ...overrides })
const binding = (level: string, storeId: string | null, offBoundStore = 0) => ({ level, storeId, offBoundStore })
const status = (bindings: unknown[] = [binding('LOW', 'main'), binding('STANDARD', null), binding('HIGH', null)], stores: unknown[] = [store('main')]) =>
  ({ stores, bindings })

async function mountPanel(): Promise<Mounted> {
  const app = mountSfc(webFile('components', 'secrets', 'SecretStorePanel.vue'), {
    components: secretUiStubs(),
    alias: { '~/composables/useApi': apiModule },
    globals: { useApi: () => ({ $api: { get } }), useI18n: () => enI18n() },
  })
  await settle()
  return app
}

const failure = (statusCode: number) => new apiModule.ApiError(statusCode, 'no', undefined, statusCode)

beforeEach(() => {
  get.mockReset().mockResolvedValue(status())
})

describe('the rows', () => {
  test('one row per level in the order of the answer, with the bound store or "Not bound"', async () => {
    const app = await mountPanel()
    expect(get).toHaveBeenCalledWith('/fleet/secret-stores')
    const ids = app.find('[data-stub="tr"]').map(node => node.props['data-testid']).filter(Boolean)
    expect(ids).toEqual(['secret-level-LOW', 'secret-level-STANDARD', 'secret-level-HIGH'])
    for (const part of ['Low', 'main', 'Reachable']) expect(textOfId(app, 'secret-level-LOW')).toContain(part)
    expect(textOfId(app, 'secret-level-STANDARD')).toContain('Standard')
    expect(textOfId(app, 'secret-level-STANDARD')).toContain('Not bound')
    expect(byId(app, 'secret-level-state-STANDARD')).toBeUndefined()
    app.unmount()
  })

  test.each([
    ['reachable and open', {}, 'Reachable'],
    ['locked', { locked: true }, 'Locked'],
    ['not reachable', { reachable: false }, 'Unreachable'],
  ])('a bound store that is %s says %s', async (_name, state, label) => {
    get.mockResolvedValue(status(undefined, [store('main', state)]))
    const app = await mountPanel()
    expect(textOfId(app, 'secret-level-state-LOW')).toBe(label)
    app.unmount()
  })

  test('says nothing about values on a previous store when there are none', async () => {
    const app = await mountPanel()
    expect(byId(app, 'secret-level-off-bound-LOW')).toBeUndefined()
    app.unmount()
  })

  test.each([
    [1, '1 value is still on a previous store; it moves when it is next rotated.'],
    [3, '3 values are still on a previous store; each moves when it is next rotated.'],
  ])('counts %i left on a previous store', async (count, sentence) => {
    get.mockResolvedValue(status([binding('LOW', 'main', count), binding('STANDARD', null), binding('HIGH', null)]))
    const app = await mountPanel()
    expect(textOfId(app, 'secret-level-off-bound-LOW')).toBe(sentence)
    app.unmount()
  })

  test('notes that the unbound high level cannot be bound, and only that level', async () => {
    const app = await mountPanel()
    expect(textOfId(app, 'secret-level-HIGH')).toContain('The high level cannot be bound in this version.')
    expect(textOfId(app, 'secret-level-STANDARD')).not.toContain('cannot be bound')
    app.unmount()
  })

  test('drops the note when the high level is bound', async () => {
    get.mockResolvedValue(status([binding('LOW', null), binding('STANDARD', null), binding('HIGH', 'main')]))
    const app = await mountPanel()
    expect(app.text()).not.toContain('cannot be bound')
    app.unmount()
  })

  test('lists a store bound to no level under "Other stores"', async () => {
    get.mockResolvedValue(status(undefined, [store('main'), store('spare', { locked: true })]))
    const app = await mountPanel()
    const other = textOfId(app, 'secret-stores-other')
    for (const part of ['Other stores', 'spare', 'Locked']) expect(other).toContain(part)
    expect(byId(app, 'secret-store-other-main')).toBeUndefined()
    app.unmount()
  })

  test('has no "Other stores" list when every store is bound', async () => {
    const app = await mountPanel()
    expect(byId(app, 'secret-stores-other')).toBeUndefined()
    app.unmount()
  })

  test('says where bindings are set', async () => {
    const app = await mountPanel()
    expect(app.text()).toContain("Bindings are set in the API's configuration and change with a restart.")
    app.unmount()
  })

  test('renders only the fields it knows, never an address', async () => {
    const extra = { address: 'https://bao.example.test:8200', mount: 'kv-mount', path: 'koda/values' }
    get.mockResolvedValue(status(
      [{ ...binding('LOW', 'main'), ...extra }, binding('STANDARD', null), binding('HIGH', null)],
      [store('main', extra), store('spare', extra)],
    ))
    const app = await mountPanel()
    for (const hidden of Object.values(extra)) expect(app.text()).not.toContain(hidden)
    app.unmount()
  })
})

describe('loading and failures', () => {
  test('shows loading until the first answer', async () => {
    get.mockImplementation(() => new Promise(() => undefined))
    const app = await mountPanel()
    expect(byId(app, 'secret-stores-loading')).toBeDefined()
    app.unmount()
  })

  test('a refused read shows the no access note and no rows', async () => {
    get.mockRejectedValue(failure(403))
    const app = await mountPanel()
    expect(textOfId(app, 'secret-stores-no-access')).toBe('You do not have permission to view secret stores.')
    expect(byId(app, 'secret-level-LOW')).toBeUndefined()
    app.unmount()
  })

  test('any other failure shows a message, and reload reads again', async () => {
    get.mockRejectedValueOnce(failure(500))
    const app = await mountPanel()
    expect(textOfId(app, 'secret-stores-failed')).toBe('The secret stores could not be loaded.')
    await click(app, 'secret-stores-reload')
    expect(get).toHaveBeenCalledTimes(2)
    expect(byId(app, 'secret-stores-failed')).toBeUndefined()
    expect(byId(app, 'secret-level-LOW')).toBeDefined()
    app.unmount()
  })

  test('reload reads the status again and shows the new state', async () => {
    const app = await mountPanel()
    get.mockResolvedValue(status(undefined, [store('main', { locked: true })]))
    await click(app, 'secret-stores-reload')
    expect(get).toHaveBeenCalledTimes(2)
    expect(textOfId(app, 'secret-level-state-LOW')).toBe('Locked')
    app.unmount()
  })
})
