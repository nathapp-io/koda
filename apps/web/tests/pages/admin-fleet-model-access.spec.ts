import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, ref, shallowRef } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { CredentialBoard } from '~/lib/fleet-credential-board'

const page = webFile('pages', 'admin', 'fleet', 'model-access.vue')
const BOARD: CredentialBoard = {
  generatedAt: '2026-10-07T00:00:00.000Z', warnDays: 7, kodaKeys: [],
  runners: [{ id: 'r1', name: 'wk-mac', enabled: true, online: true, readable: true, providerVault: true, lastSeenAt: null }],
  providers: [{ providerId: 'claude', cells: { r1: { state: 'ok', kind: 'oauth' } } }],
  profiles: [{ name: 'fast', runners: { r1: { present: true, needs: { protocol: 'native', providers: ['claude'], sandbox: false } } } }],
}

type Get = jest.Mock<(path: string) => Promise<unknown>>
type Replace = jest.Mock<(location: unknown) => Promise<void>>

function mountPage(get: Get, query: Record<string, unknown> = {}, includeKeys = false) {
  const replace: Replace = jest.fn(async () => undefined)
  const components = {
    ...uiStubs,
    ...(!includeKeys ? { FleetCredentialsStoredKeys: { setup: () => () => Vue.h('x-stored-keys-stub') } } : {}),
    Tabs: {
      inheritAttrs: false,
      props: ['modelValue'],
      setup(props: { modelValue: string }, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) {
        return () => Vue.h('x-tabs', { ...attrs, 'data-model-value': props.modelValue }, [slots.default?.()])
      },
    },
  }
  const app = mountSfc(page, {
    components,
    fleetComponents: includeKeys
      ? ['FleetCredentialsCredentialGrid', 'FleetCredentialsProfileInventory', 'FleetCredentialsStoredKeys']
      : ['FleetCredentialsCredentialGrid', 'FleetCredentialsProfileInventory'],
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref, computed, shallowRef, onMounted: Vue.onMounted,
      useI18n: () => enI18n(),
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      useConfirm: () => ({ confirm: async () => true }),
      useGlobalPermissions: () => ({ permissions: ref({ has: () => true }) }),
      useApi: () => ({ $api: { get } }),
      useRoute: () => ({ query }), useRouter: () => ({ replace }),
      definePageMeta: () => undefined,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  return { app, replace, settle, byId: (id: string) => app.find(`[data-testid="${id}"]`) }
}

describe('admin fleet model access page', () => {
  test('AC-1: mounting reads the credential board once', async () => {
    const get: Get = jest.fn(async () => BOARD)
    const p = mountPage(get)
    await p.settle()
    expect(get.mock.calls.map(([path]) => path)).toEqual(['/fleet/credential-board'])
  })

  test('AC-2: renders Model access title', async () => {
    const p = mountPage(jest.fn(async () => BOARD) as Get)
    await p.settle()
    expect(p.app.find('[data-stub="page-header"]')[0].props.title).toBe('Model access')
  })

  test('AC-3: renders the three tab triggers in order', async () => {
    const p = mountPage(jest.fn(async () => BOARD) as Get)
    await p.settle()
    const ids = ['fleet-credentials-tab-grid', 'model-access-tab-keys', 'fleet-credentials-tab-profiles']
    expect(ids.map((id) => p.byId(id).length)).toEqual([1, 1, 1])
    const triggerNodes = ids.map((id) => p.app.find(`[data-testid="${id}"]`)[0])
    expect(triggerNodes.map((trigger) => trigger.parent?.children.indexOf(trigger))).toEqual([0, 1, 2])
  })

  test('AC-4: no query opens Access', async () => {
    const p = mountPage(jest.fn(async () => BOARD) as Get)
    await p.settle()
    expect(p.app.one('[data-stub="tabs"]')?.props['data-model-value'] ?? p.app.one('x-tabs')?.props['data-model-value']).toBe('access')
  })

  test('AC-5: profiles query opens Profiles', async () => {
    const p = mountPage(jest.fn(async () => BOARD) as Get, { tab: 'profiles' })
    await p.settle()
    expect(p.app.one('x-tabs')?.props['data-model-value']).toBe('profiles')
  })

  test('AC-6: Stored keys tab mounts the real StoredKeys component and its refresh control', async () => {
    const get: Get = jest.fn(async (path) => path === '/fleet/credential-board' ? BOARD : { items: [], total: 0 })
    const p = mountPage(get, { tab: 'keys' }, true)
    await p.settle()
    expect(p.byId('provider-keys-refresh')).toHaveLength(1)
  })

  test('AC-7: changing tabs writes the selected tab to the query', async () => {
    const p = mountPage(jest.fn(async () => BOARD) as Get)
    await p.settle()
    const tabs = p.app.one('x-tabs')
    const update = tabs?.props['onUpdate:modelValue'] as ((value: string) => void) | undefined
    expect(update).toBeDefined()
    update?.('keys')
    expect(p.replace).toHaveBeenCalledWith({ query: { tab: 'keys' } })
  })

  test('AC-8 and AC-15: 403 renders forbidden notice without tabs', async () => {
    const p = mountPage(jest.fn(async () => { throw new ApiError(403, 'forbidden') }) as Get)
    await p.settle()
    expect(p.byId('fleet-credentials-forbidden')).toHaveLength(1)
    expect(p.app.one('x-tabs')).toBeUndefined()
  })

  test('AC-9: Stored keys warns when every runner vault is off', async () => {
    const board = { ...BOARD, runners: [{ ...BOARD.runners[0], providerVault: false }] }
    const p = mountPage(jest.fn(async () => board) as Get, { tab: 'keys' })
    await p.settle()
    const warning = p.byId('model-access-vault-off')[0]
    expect(warning.props.role).toBe('status')
    expect(p.app.textOf(warning)).toBe('No runner uses koda keys yet. Run `koda-runner vault enable` on a runner.')
  })

  test('AC-10: Stored keys does not warn when a usable vault runner exists', async () => {
    const p = mountPage(jest.fn(async () => BOARD) as Get, { tab: 'keys' })
    await p.settle()
    expect(p.byId('model-access-vault-off')).toHaveLength(0)
  })

  test('AC-11: failed first read renders ErrorState', async () => {
    const p = mountPage(jest.fn(async () => { throw new Error('network') }) as Get)
    await p.settle()
    expect(p.app.find('[data-stub="error-state"]')).toHaveLength(1)
  })

  test('AC-12: retry reads the credential board again', async () => {
    const get: Get = jest.fn(async () => { throw new Error('network') })
    const p = mountPage(get)
    await p.settle()
    const retry = p.app.find('[data-stub="error-state"]')[0].props.onRetry as () => void
    retry()
    await p.settle()
    expect(get).toHaveBeenCalledTimes(2)
  })

  test('AC-13: Refresh reads the credential board a second time', async () => {
    const get: Get = jest.fn(async () => BOARD)
    const p = mountPage(get)
    await p.settle()
    ;(p.byId('fleet-credentials-refresh')[0].props.onClick as () => void)()
    await p.settle()
    expect(get).toHaveBeenCalledTimes(2)
  })

  test('AC-14: an empty board renders the Access empty state', async () => {
    const board: CredentialBoard = { ...BOARD, runners: [], providers: [], profiles: [], kodaKeys: [] }
    const p = mountPage(jest.fn(async () => board) as Get)
    await p.settle()
    expect(p.app.find('[data-stub="empty-state"]')[0].props.message).toBe('No runners enrolled')
  })
})
